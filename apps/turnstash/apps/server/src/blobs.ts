import { randomUUID } from "node:crypto";
import { exists, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { BadRequest, NotFound } from "@aqt/turnstash-api";
import { fileTypeOf, sha256Hex } from "@aqt/turnstash-core";
import { and, asc, eq, gt, gte, inArray, isNotNull, lt, or, type SQL, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { ServerConfig } from "./config.ts";
import { Db, inTransaction } from "./db/client.ts";
import { blobs, blobsToMove, recordBlobs } from "./db/schema.ts";

const blobLockNamespace = 7_365_743;

export const lockBlobs = Effect.fn("Blobs.lock")(function* (sha256s: ReadonlyArray<string>) {
  if (sha256s.length === 0) return;
  const db = yield* Db;
  yield* db.execute(sql`
    SELECT pg_advisory_xact_lock(${blobLockNamespace}, lock_key)
    FROM (
      SELECT DISTINCT hashtext(value) AS lock_key
      FROM unnest(${sql.param(sha256s)}::text[]) AS value
      ORDER BY lock_key
    ) AS locks`);
});

export class FileError extends Schema.TaggedError<FileError>()("FileError", {
  cause: Schema.Defect(),
}) {}

// Not interruptible: a write or a delete that goes on alone would outlive the lock of its digest.
const attempt = <A>(body: () => Promise<A>) =>
  Effect.uninterruptible(
    Effect.tryPromise({ try: body, catch: (cause) => new FileError({ cause }) }),
  );

const pathOf = (directory: string, sha256: string) => join(directory, sha256.slice(0, 2), sha256);

// Whoever writes a file holds the lock of its digest, so one that was interrupted is simply written again.
const writeFile = (path: string, data: Uint8Array) =>
  attempt(async () => {
    const folder = dirname(path);
    await mkdir(folder, { recursive: true });
    const file = await open(`${path}.tmp`, "w", 0o600);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(`${path}.tmp`, path);
    // The new name has to survive a power cut too. Windows cannot open a folder.
    if (process.platform === "win32") return;
    for (const changed of [folder, dirname(folder)]) {
      const parent = await open(changed, "r");
      await parent.sync().finally(() => parent.close());
    }
  });

const longSide = 1568;
const quality = 60;

// Only a PNG or JPEG gets smaller, and only when that helps. The result is a WebP, which stays as it is from then on.
const smaller = (data: Uint8Array) =>
  /^image\/(?:png|jpeg)$/.test(fileTypeOf(data) ?? "")
    ? Effect.tryPromise(async () => {
        const { width, height } = await new Bun.Image(data).metadata();
        const scale = Math.min(1, longSide / Math.max(width, height));
        const size = (side: number) => Math.max(1, Math.round(side * scale));
        const image = new Bun.Image(data).resize(size(width), size(height));
        const small = await image.webp({ quality }).bytes();
        return small.length < data.length ? small : data;
      }).pipe(Effect.orElseSucceed(() => data))
    : Effect.succeed(data);

const setFile = Effect.fn("Blobs.setFile")(function* (sha256: string, data: Uint8Array) {
  const db = yield* Db;
  const mediaType = fileTypeOf(data) ?? "application/octet-stream";
  yield* db.update(blobs).set({ bytes: data.length, mediaType }).where(eq(blobs.sha256, sha256));
});

/** A record names the file, and it has yet to arrive. */
const absent = sql`(${blobs.bytes} IS NULL AND NOT EXISTS (
  SELECT 1 FROM ${blobsToMove} WHERE ${blobsToMove.sha256} = ${blobs.sha256}))`;
const unlinked = sql`NOT EXISTS (SELECT 1 FROM ${recordBlobs} WHERE ${recordBlobs.sha256} = ${blobs.sha256})`;

/** The files among these that an agent has to send, also those gone from the folder, as after a restore without it. */
export const lackingFiles = Effect.fn("Blobs.lacking")(function* (sha256s: ReadonlyArray<string>) {
  const db = yield* Db;
  const { filesDir } = yield* ServerConfig;
  const rows = yield* db
    .select({ sha256: blobs.sha256, bytes: blobs.bytes })
    .from(blobs)
    .where(and(inArray(blobs.sha256, [...sha256s]), or(absent, isNotNull(blobs.bytes))));
  const lacking = yield* Effect.filter(
    rows,
    ({ sha256, bytes }) =>
      bytes === null
        ? Effect.succeed(true)
        : attempt(() => exists(pathOf(filesDir, sha256))).pipe(Effect.map((here) => !here)),
    { concurrency: 16 },
  );
  return lacking.map(({ sha256 }) => sha256);
});

export const heldFiles = Effect.fn("Blobs.held")(function* (sha256s: ReadonlyArray<string>) {
  const db = yield* Db;
  const rows = yield* db
    .select({ sha256: blobs.sha256 })
    .from(blobs)
    .where(inArray(blobs.sha256, [...sha256s]));
  return new Set(rows.map(({ sha256 }) => sha256)).difference(
    new Set(yield* lackingFiles(sha256s)),
  );
});

// The caller holds the lock of the digest. A transaction that fails later leaves the file, and its retry finds it.
const storeFile = Effect.fn("Blobs.store")(function* (sha256: string, data: Uint8Array) {
  const { filesDir, imageSize } = yield* ServerConfig;
  if ((yield* lackingFiles([sha256])).length === 0) return;
  const kept = imageSize === "small" ? yield* smaller(data) : data;
  yield* writeFile(pathOf(filesDir, sha256), kept);
  yield* setFile(sha256, kept);
});

interface RecordFiles {
  readonly id: number;
  readonly blobs?: ReadonlyMap<string, Buffer>;
  readonly sha256s: ReadonlySet<string>;
  /** Those that are linked only when the server holds the file already, so that no agent is asked for them. */
  readonly skipped?: ReadonlySet<string>;
}

export const linkFiles = Effect.fn("Blobs.link")(function* (all: ReadonlyArray<RecordFiles>) {
  const db = yield* Db;
  const named = [...new Set(all.flatMap((record) => [...record.sha256s]))];
  if (named.length === 0) return;
  yield* lockBlobs(named);
  const known = all.some((record) => (record.skipped?.size ?? 0) > 0)
    ? yield* db
        .select({ sha256: blobs.sha256 })
        .from(blobs)
        .where(and(inArray(blobs.sha256, named), sql`NOT ${absent}`))
    : [];
  const held = new Set(known.map(({ sha256 }) => sha256));
  const records = all.map(({ id, blobs: data, sha256s, skipped }) => ({
    id,
    blobs: data,
    sha256s: [...sha256s].filter(
      (sha256) => !skipped?.has(sha256) || held.has(sha256) || data?.has(sha256),
    ),
  }));
  const linked = [...new Set(records.flatMap((record) => record.sha256s))];
  if (linked.length === 0) return;
  yield* db
    .insert(blobs)
    .values(linked.map((sha256) => ({ sha256 })))
    .onConflictDoNothing();
  yield* db
    .insert(recordBlobs)
    .values(
      records.flatMap(({ id, sha256s }) => sha256s.map((sha256) => ({ recordId: id, sha256 }))),
    )
    .onConflictDoNothing();
  const files = new Map(records.flatMap((record) => [...(record.blobs ?? [])]));
  for (const [sha256, data] of files) yield* storeFile(sha256, data);
});

/** Links each record to exactly the files it names and does not skip, whether they have arrived or not. */
export const setRecordBlobs = Effect.fn("Blobs.setForRecords")(function* (
  records: ReadonlyArray<RecordFiles>,
) {
  if (records.length === 0) return;
  const db = yield* Db;
  const recordIds = records.map((record) => record.id);
  // A trimmed segment can hand over more records than one statement takes parameters, so their ids travel as
  // one array.
  const ofRecords = sql`${recordBlobs.recordId} = ANY(${sql.param(recordIds)}::bigint[])`;
  const linked = yield* db
    .select({ sha256: recordBlobs.sha256 })
    .from(recordBlobs)
    .where(ofRecords);
  // Before the links go, or this and a cleanup that deletes them too wait for each other.
  yield* lockBlobs([
    ...new Set([
      ...linked.map(({ sha256 }) => sha256),
      ...records.flatMap(({ sha256s }) => [...sha256s]),
    ]),
  ]);
  yield* db.delete(recordBlobs).where(ofRecords);
  yield* linkFiles(records);
});

/** Stores a file that a record names. One that no record names, or that is here already, is dropped. */
export const pushImage = Effect.fn("Blobs.pushImage")(function* (sha256: string, data: Uint8Array) {
  if (sha256Hex(data) !== sha256)
    return yield* new BadRequest({ message: "The image does not match its digest." });
  yield* inTransaction(Effect.andThen(lockBlobs([sha256]), storeFile(sha256, data)));
});

/** Runs a transaction for each matching file, one after the other, and counts those that did something. */
const eachBlob = Effect.fn("Blobs.each")(function* <E, R>(
  where: SQL,
  body: (sha256: string) => Effect.Effect<boolean, E, R>,
) {
  const db = yield* Db;
  let after = "";
  let changed = 0;
  while (true) {
    const rows = yield* db
      .select({ sha256: blobs.sha256 })
      .from(blobs)
      .where(and(where, gt(blobs.sha256, after)))
      .orderBy(asc(blobs.sha256))
      .limit(500);
    for (const { sha256 } of rows)
      if (yield* inTransaction(Effect.andThen(lockBlobs([sha256]), body(sha256)))) changed += 1;
    const last = rows.at(-1);
    if (last === undefined) return changed;
    after = last.sha256;
  }
});

// The row goes only once the file is on the disk and reads back with its digest.
const moveBlob = Effect.fn("Blobs.moveOne")(function* (sha256: string) {
  const db = yield* Db;
  const { filesDir } = yield* ServerConfig;
  const [row] = yield* db.select().from(blobsToMove).where(eq(blobsToMove.sha256, sha256));
  if (row === undefined) return false;
  const path = pathOf(filesDir, sha256);
  yield* writeFile(path, row.data);
  if (sha256Hex(yield* attempt(() => readFile(path))) !== sha256) {
    yield* Effect.logError("a file does not match its digest and stays in Postgres", { sha256 });
    return false;
  }
  yield* setFile(sha256, row.data);
  yield* db.delete(blobsToMove).where(eq(blobsToMove.sha256, sha256));
  return true;
});

/** Moves the files that Postgres held before 0.14 to the folder. */
export const moveBlobs = Effect.fn("Blobs.move")(function* () {
  const db = yield* Db;
  const moved = yield* eachBlob(
    inArray(blobs.sha256, db.select({ sha256: blobsToMove.sha256 }).from(blobsToMove)),
    moveBlob,
  );
  if (moved === 0) return;
  // Returns the space to the disk, which deleting the rows does not.
  if ((yield* db.$count(blobsToMove)) === 0) yield* db.execute(sql`TRUNCATE ${blobsToMove}`);
  yield* Effect.logInfo("moved files out of Postgres", { moved });
});

/**
 * Deletes files that no record names. The row forgets its file before the file goes, so when a record names it
 * again in between, its agent is asked for it.
 */
export const deleteUnlinkedBlobs = Effect.fn("Blobs.deleteUnlinked")(function* () {
  const { filesDir } = yield* ServerConfig;
  const only = (sha256: string) => and(eq(blobs.sha256, sha256), unlinked);
  yield* eachBlob(unlinked, (sha256) =>
    Effect.gen(function* () {
      const db = yield* Db;
      const forgotten = yield* db
        .update(blobs)
        .set({ bytes: null, mediaType: null })
        .where(only(sha256))
        .returning({ sha256: blobs.sha256 });
      if (forgotten.length > 0) yield* db.delete(blobsToMove).where(eq(blobsToMove.sha256, sha256));
      return true;
    }),
  );
  yield* eachBlob(sql`${unlinked} AND ${absent}`, (sha256) =>
    Effect.gen(function* () {
      const db = yield* Db;
      if ((yield* db.$count(blobs, and(only(sha256), absent))) === 0) return false;
      yield* attempt(() => rm(pathOf(filesDir, sha256), { force: true }));
      yield* db.delete(blobs).where(eq(blobs.sha256, sha256));
      return true;
    }),
  );
});

/** Makes the stored images smaller. Their full versions are gone afterwards. */
export const shrinkImages = Effect.fn("Blobs.shrink")(function* () {
  const { filesDir } = yield* ServerConfig;
  const total = { images: 0, before: 0, after: 0 };
  yield* eachBlob(inArray(blobs.mediaType, ["image/png", "image/jpeg"]), (sha256) =>
    Effect.gen(function* () {
      const path = pathOf(filesDir, sha256);
      const data = yield* attempt(() => readFile(path)).pipe(
        Effect.tapError((error) => Effect.logError("a stored file cannot be read", error)),
        Effect.orElseSucceed(() => undefined),
      );
      if (data === undefined) return false;
      const small = yield* smaller(data);
      if (small !== data) yield* writeFile(path, small);
      // After an interruption the file can be small already while its row says otherwise.
      yield* setFile(sha256, small);
      total.images += 1;
      total.before += data.length;
      total.after += small.length;
      return true;
    }),
  );
  return total;
});

/** Fails when the folder cannot hold files, before anything is sent to this server. */
export const checkFilesDir = Effect.gen(function* () {
  const { filesDir } = yield* ServerConfig;
  // Beside the files, because a write also opens the folder above its own.
  const probe = join(filesDir, "00", `.probe-${randomUUID()}`);
  yield* writeFile(probe, new Uint8Array());
  yield* attempt(() => rm(probe));
});

/** The bytes of a file, by its digest or the first 16 characters of it. */
export const getBlob = Effect.fn("Blobs.get")(function* (key: string) {
  const db = yield* Db;
  const { filesDir } = yield* ServerConfig;
  const [row] = yield* db
    .select({ sha256: blobs.sha256, bytes: blobs.bytes, waiting: blobsToMove.data })
    .from(blobs)
    .leftJoin(blobsToMove, eq(blobsToMove.sha256, blobs.sha256))
    .where(and(gte(blobs.sha256, key), lt(blobs.sha256, `${key}g`)))
    .limit(1);
  if (row?.waiting) return row.waiting;
  const missing = new NotFound({ entity: "image", id: key });
  if (!row?.bytes) return yield* missing;
  return yield* attempt(() => readFile(pathOf(filesDir, row.sha256))).pipe(
    Effect.tapError((error) => Effect.logError("a stored file cannot be read", error)),
    Effect.mapError(() => missing),
  );
});
