import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { zstdDecompress } from "node:zlib";

import { sql } from "drizzle-orm";
import { Cause, Effect, Schema } from "effect";

import type { Database } from "./client.ts";
import { failureSummary } from "./errors.ts";

const decompress = promisify(zstdDecompress);
const decodeEntries = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.Number, Schema.String]))),
);

/** Held by whichever process is changing the schema. */
export const migrationLock = 7_365_742_019;

// Another server that starts at the same time may drop the table as soon as it is empty, so each transaction
// takes the lock of the migrations before it looks.
const lockSegments = Effect.fn("Db.lockSegments")(function* (tx: Database) {
  yield* tx.execute(sql`SET LOCAL statement_timeout = 0`);
  yield* tx.execute(sql`SELECT pg_advisory_xact_lock(${migrationLock})`);
  const [table] = yield* tx.execute<{ found: boolean }>(
    sql`SELECT to_regclass('public.record_segments') IS NOT NULL AS found`,
    "objects",
  );
  return table?.found === true;
});

const md5 = (text: string) => createHash("md5").update(text).digest("hex");

// The packed copy goes in the transaction that writes its records back, and only once Postgres holds each of
// them as it was packed.
const unpackSegment = Effect.fn("Db.unpackSegment")(function* (tx: Database, id: number) {
  if (!(yield* lockSegments(tx))) return;
  const [segment] = yield* tx.execute<{ data: Buffer }>(
    sql`SELECT data FROM record_segments WHERE id = ${id}`,
    "objects",
  );
  // A server that starts at the same time was faster.
  if (segment === undefined) return;
  const json = yield* Effect.tryPromise(() => decompress(segment.data));
  const packed = new Map(yield* decodeEntries(json.toString("utf8")));
  const written = yield* tx.execute<{ id: number; hash: string }>(
    sql`UPDATE source_records SET payload = packed.payload, segment_ref = NULL
      FROM unnest(${sql.param([...packed.keys()])}::bigint[], ${sql.param([...packed.values()])}::text[])
        AS packed(id, payload)
      WHERE source_records.id = packed.id AND segment_ref = ${id}
      RETURNING source_records.id::float8 AS id, md5(source_records.payload) AS hash`,
    "objects",
  );
  const [left] = yield* tx.execute<{ records: number }>(
    sql`SELECT count(*)::int AS records FROM source_records WHERE segment_ref = ${id}`,
    "objects",
  );
  if (left?.records !== 0 || written.some((row) => row.hash !== md5(packed.get(row.id) ?? "")))
    return yield* Effect.die(`packed segment ${id} does not hold all of its records`);
  yield* tx.execute(sql`DELETE FROM record_segments WHERE id = ${id}`);
});

/**
 * Versions 0.11 to 0.13 packed the raw records of idle sessions into compressed segments. This writes them back
 * before the migration that drops the segments, one segment per transaction: an interrupted start goes on where
 * it stopped, and until the last one is done the previous version can still read everything.
 */
export const unpackSegments = Effect.fn("Db.unpackSegments")(function* (db: Database) {
  const segments = yield* db.transaction((tx) =>
    Effect.gen(function* () {
      if (!(yield* lockSegments(tx))) return [];
      return yield* tx.execute<{ id: number; bytes: number }>(
        sql`SELECT id::float8 AS id, octet_length(data) AS bytes FROM record_segments ORDER BY id`,
        "objects",
      );
    }),
  );
  if (segments.length === 0) return;
  const bytes = segments.reduce((sum, segment) => sum + segment.bytes, 0);
  yield* Effect.logInfo("unpacking raw records; the server answers once this is done", {
    segments: segments.length,
    packedMB: Math.ceil(bytes / 1e6),
  });
  const damaged: Array<number> = [];
  for (const [index, { id }] of segments.entries()) {
    yield* db
      .transaction((tx) => unpackSegment(tx, id))
      .pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterrupts(cause),
          (cause) => {
            damaged.push(id);
            return Effect.logError("a packed segment could not be unpacked", {
              segment: id,
              ...failureSummary(cause),
            });
          },
        ),
      );
    if ((index + 1) % 500 === 0)
      yield* Effect.logInfo("unpacking raw records", { done: index + 1, of: segments.length });
  }
  if (damaged.length > 0)
    return yield* Effect.die(
      `${damaged.length} packed segments could not be unpacked (${damaged.slice(0, 20).join(", ")}). They were kept, and the previous version still reads this database.`,
    );
});
