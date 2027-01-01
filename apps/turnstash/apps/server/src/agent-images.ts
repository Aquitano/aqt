import {
  isJsonArray,
  isJsonObject,
  parseJsonObject,
  type ProviderId,
  referencesOf,
} from "@aqt/turnstash-core";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { Effect, Predicate, type Schema } from "effect";

import { deleteUnlinkedBlobs, heldFiles, lockBlobs } from "./blobs.ts";
import { ServerConfig } from "./config.ts";
import { Db, inTransaction } from "./db/client.ts";
import { blobs, recordBlobs, sourceRecords, type StoredPart } from "./db/schema.ts";
import { payloadsOf } from "./segments.ts";

// Goes by the digest, so every machine, retry and cleanup picks the same tenth.
const isSampled = (sha256: string) => Number.parseInt(sha256.slice(0, 4), 16) % 10 === 0;

const listOf = (value: Schema.Json | undefined): ReadonlyArray<Schema.Json> =>
  value !== undefined && isJsonArray(value) ? value : [];

/** What the user wrote or attached in a Claude Code record. A tool result is the agent's, and a block beside it is not. */
const claudeInput = (record: Schema.JsonObject): ReadonlyArray<Schema.Json> => {
  if (record["type"] === "attachment") return [record];
  const message = record["message"];
  if (record["type"] !== "user" || !isJsonObject(message)) return [];
  const content = message["content"] ?? null;
  return (isJsonArray(content) ? content : [content]).filter(
    (block) => !(isJsonObject(block) && block["type"] === "tool_result"),
  );
};

/** The same for Codex, which repeats earlier messages when it compacts a session. */
const codexInput = ({ payload }: Schema.JsonObject): ReadonlyArray<Schema.Json> => {
  if (payload === undefined || !isJsonObject(payload)) return [];
  const item = payload["item"];
  return [payload, item, ...listOf(payload["replacement_history"])].flatMap((entry) =>
    entry !== undefined &&
    isJsonObject(entry) &&
    (entry["role"] === "user" ||
      entry["type"] === "user_message" ||
      entry["type"] === "UserMessage")
      ? [entry]
      : [],
  );
};

/** The providers whose records show by themselves who put an image in. The others keep every image. */
const inputOf: Partial<Record<ProviderId, typeof claudeInput>> = {
  claude: claudeInput,
  codex: codexInput,
};

const digestsOf = (text: string) => new Set(referencesOf(text).map(({ sha256 }) => sha256));

/** The images in a record that the user did not put in. */
const agentImagesOf = (provider: ProviderId, payload: string): ReadonlySet<string> => {
  const named = digestsOf(payload);
  const input = inputOf[provider];
  if (named.size === 0 || input === undefined) return new Set();
  const record = parseJsonObject(payload);
  return record === undefined
    ? new Set()
    : named.difference(digestsOf(JSON.stringify(input(record))));
};

/** The images in a record that AGENT_IMAGES leaves out. */
export const skippedImages = Effect.fn("AgentImages.skipped")(function* (
  provider: ProviderId,
  payload: string,
) {
  const { agentImages } = yield* ServerConfig;
  if (agentImages === "all") return new Set<string>();
  const images = [...agentImagesOf(provider, payload)];
  return new Set(agentImages === "sample" ? images.filter((sha256) => !isSampled(sha256)) : images);
});

const callIdsOf = (payload: string): ReadonlyArray<string> => {
  const record = parseJsonObject(payload);
  const message = record?.["message"];
  const results =
    message !== undefined && isJsonObject(message)
      ? listOf(message["content"])
      : [record?.["payload"] ?? null];
  return results.flatMap((block) =>
    isJsonObject(block) ? [block["call_id"], block["tool_use_id"]].filter(Predicate.isString) : [],
  );
};

// How far before its output a call is looked for in its session. The ids of the rows do not tell, because batches
// of several machines arrive at the same time and in any order.
const nearby = 100;
const attachmentPath = String.raw`\.t3[\\/]+[^"' ]{0,80}attachments[\\/]`;

/** The records in which an agent opened a file that the user attached in T3 Code, which may only pass on its path. */
export const opensAttachment = Effect.fn("AgentImages.opensAttachment")(function* (
  records: ReadonlyArray<{ readonly id: number; readonly payload: string }>,
) {
  if (records.length === 0) return new Set<number>();
  const db = yield* Db;
  const ids = sql`${sql.param(records.map(({ id }) => id))}::bigint[]`;
  // The key of a record is where its line starts in the file, so a shorter one comes first.
  const near = yield* db.execute<{ id: number }>(
    sql`SELECT id::float8 AS id FROM (
      SELECT id, count(*) FILTER (WHERE id = ANY(${ids})) OVER (
        PARTITION BY stream_ref ORDER BY length(record_key), record_key
        ROWS BETWEEN CURRENT ROW AND ${sql.raw(String(nearby))} FOLLOWING
      ) AS outputs
      FROM ${sourceRecords}
      WHERE stream_ref IN (SELECT stream_ref FROM ${sourceRecords} WHERE id = ANY(${ids}))
    ) AS placed
    WHERE outputs > 0`,
    "objects",
  );
  const rows = yield* db
    .select({
      id: sourceRecords.id,
      payload: sourceRecords.payload,
      segmentRef: sourceRecords.segmentRef,
    })
    .from(sourceRecords)
    .where(
      and(
        // As a list, so that Postgres fetches these rows by id. Given the query it reads every payload instead.
        sql`${sourceRecords.id} = ANY(${sql.param(near.map(({ id }) => id))}::bigint[])`,
        sql`(${sourceRecords.payload} IS NULL OR ${sourceRecords.payload} ~ ${attachmentPath})`,
      ),
    );
  const path = new RegExp(attachmentPath);
  // Codex repeats many calls in one record when it compacts a session, so that one says nothing about a single call.
  const calls = [...(yield* payloadsOf(rows)).values()].filter(
    (payload) => path.test(payload) && parseJsonObject(payload)?.["type"] !== "compacted",
  );
  if (calls.length === 0) return new Set<number>();
  return new Set(
    records.flatMap(({ id, payload }) =>
      callIdsOf(payload).some((call) =>
        calls.some((opened) => opened.includes(JSON.stringify(call))),
      )
        ? [id]
        : [],
    ),
  );
});

/** The parts without the digest of each image that the server does not hold, so nothing offers to open it. */
export const withHeldImages = Effect.fn("AgentImages.held")(function* <
  Row extends { readonly parts: ReadonlyArray<StoredPart> },
>(rows: ReadonlyArray<Row>) {
  const named = rows.flatMap(({ parts }) =>
    parts.flatMap((part) => (part.type === "image" && part.sha256 ? [part.sha256] : [])),
  );
  if (named.length === 0) return rows;
  // A folder that cannot be read must not hide the text of a session.
  const held = yield* heldFiles(named).pipe(
    Effect.catchTag("FileError", () => Effect.succeed(new Set(named))),
  );
  return rows.map((row): Row => {
    const parts = row.parts.map((part) => {
      if (part.type !== "image" || part.sha256 === undefined || held.has(part.sha256)) return part;
      const { sha256: _, ...rest } = part;
      return rest;
    });
    return { ...row, parts };
  });
});

const pageRows = 500;

/**
 * Deletes the stored images that only agents looked at, or tells how many there are. Images whose records do not
 * say who put them in stay, and so does one that arrives in a new record meanwhile.
 */
export const deleteAgentImages = Effect.fn("AgentImages.delete")(function* ({
  preview,
  keepSample,
}: {
  readonly preview: boolean;
  readonly keepSample: boolean;
}) {
  const db = yield* Db;
  const agent = new Set<string>();
  const user = new Set<string>();
  // A record that is replaced keeps its id and gets a new time.
  const judged = new Map<number, number>();
  let after = 0;
  while (true) {
    const rows = yield* db
      .select({
        id: sourceRecords.id,
        provider: sourceRecords.provider,
        payload: sourceRecords.payload,
        segmentRef: sourceRecords.segmentRef,
        ingestedAt: sourceRecords.ingestedAt,
      })
      .from(sourceRecords)
      .where(
        and(
          gt(sourceRecords.id, after),
          sql`EXISTS (SELECT 1 FROM ${recordBlobs} WHERE ${recordBlobs.recordId} = ${sourceRecords.id})`,
        ),
      )
      .orderBy(asc(sourceRecords.id))
      .limit(pageRows);
    const last = rows.at(-1);
    if (last === undefined) break;
    after = last.id;
    const payloads = yield* payloadsOf(rows);
    for (const { id, ingestedAt } of rows) judged.set(id, ingestedAt.getTime());
    const images = rows.map(({ id, provider }) => {
      const payload = payloads.get(id) ?? "";
      return { id, payload, ofAgent: agentImagesOf(provider, payload) };
    });
    const attached = yield* opensAttachment(images.filter(({ ofAgent }) => ofAgent.size > 0));
    for (const { id, payload, ofAgent } of images)
      for (const sha256 of digestsOf(payload))
        (ofAgent.has(sha256) && !attached.has(id) ? agent : user).add(sha256);
  }
  const stored = yield* db
    .select({ sha256: blobs.sha256, bytes: blobs.bytes, mediaType: blobs.mediaType })
    .from(blobs);
  const total = { images: 0, bytes: 0, kept: 0, keptBytes: 0 };
  for (const { sha256, bytes, mediaType } of stored) {
    if (bytes === null) continue;
    const goes =
      agent.has(sha256) &&
      !user.has(sha256) &&
      mediaType?.startsWith("image/") === true &&
      !(keepSample && isSampled(sha256));
    const deleted =
      goes &&
      (preview ||
        (yield* inTransaction(
          Effect.gen(function* () {
            yield* lockBlobs([sha256]);
            const tx = yield* Db;
            const links = yield* tx
              .select({ id: sourceRecords.id, ingestedAt: sourceRecords.ingestedAt })
              .from(recordBlobs)
              .innerJoin(sourceRecords, eq(sourceRecords.id, recordBlobs.recordId))
              .where(eq(recordBlobs.sha256, sha256));
            if (links.some(({ id, ingestedAt }) => judged.get(id) !== ingestedAt.getTime()))
              return false;
            yield* tx.delete(recordBlobs).where(eq(recordBlobs.sha256, sha256));
            return true;
          }),
        )));
    total[deleted ? "images" : "kept"] += 1;
    total[deleted ? "bytes" : "keptBytes"] += bytes;
  }
  if (!preview) yield* deleteUnlinkedBlobs();
  return total;
});
