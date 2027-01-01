import {
  isJsonArray,
  isJsonObject,
  type Normalizer,
  parseJsonObject,
  type ProviderId,
  referencesOf,
  type SourceRecordRow,
} from "@aqt/turnstash-core";
import { eq, inArray, sql } from "drizzle-orm";
import { Effect, Predicate, Result } from "effect";

import { ServerConfig } from "./config.ts";
import { Db } from "./db/client.ts";
import { blobs, blobsToMove, recordBlobs, type StoredPart } from "./db/schema.ts";

/** The providers whose records show by themselves who put an image in. The others keep every image. */
const judged: ReadonlyArray<ProviderId> = ["claude", "codex"];

// Goes by the digest, so every machine, retry and cleanup picks the same tenth.
const isSampled = (sha256: string) => Number.parseInt(sha256.slice(0, 4), 16) % 10 === 0;

/**
 * The images in a record that the user did not put in and that AGENT_IMAGES leaves out. Codex repeats earlier
 * messages in other records, and the copy of a user's image there counts as the agent's.
 */
export const skippedImages = Effect.fn("AgentImages.skipped")(function* (
  normalizer: Normalizer,
  conversationKey: string | null,
  record: SourceRecordRow,
) {
  const { agentImages } = yield* ServerConfig;
  const named = referencesOf(record.payload).map(({ sha256 }) => sha256);
  if (agentImages === "all" || named.length === 0 || !judged.includes(normalizer.id))
    return new Set<string>();
  // A record that cannot be read must not stop a sync, and its images are kept.
  const read = Result.try(() => normalizer.normalize(conversationKey ?? "", [record]));
  if (Result.isFailure(read)) return new Set<string>();
  const messages = read.success?.messages ?? [];
  const said = JSON.stringify(
    messages.flatMap(({ role, parts }) => (role === "user" ? [parts] : [])),
  );
  return new Set(
    named.filter(
      (sha256) => !said.includes(sha256) && !(agentImages === "sample" && isSampled(sha256)),
    ),
  );
});

const callIdsOf = (provider: ProviderId, payload: string): ReadonlyArray<string> => {
  const record = parseJsonObject(payload);
  const body = record?.[provider === "codex" ? "payload" : "message"];
  if (!isJsonObject(body)) return [];
  const ids =
    provider === "codex"
      ? [body["call_id"]]
      : (isJsonArray(body["content"]) ? body["content"] : []).map((block) =>
          isJsonObject(block) ? block["tool_use_id"] : undefined,
        );
  return ids.filter(Predicate.isString);
};

// A call and its output are sent in one go, so their rows are close together.
const rowsBack = 50;

/** Records in which the agent opened a file that the user attached in T3 Code, which can pass only its path on. */
export const opensAttachment = Effect.fn("AgentImages.opensAttachment")(function* (
  records: ReadonlyArray<{
    readonly id: number;
    readonly provider: ProviderId;
    readonly payload: string;
  }>,
) {
  const calls = records.flatMap(({ id, provider, payload }) =>
    callIdsOf(provider, payload).map((call) => ({ id, call })),
  );
  if (calls.length === 0) return new Set<number>();
  const db = yield* Db;
  const rows = yield* db.execute<{ id: number }>(
    sql`SELECT DISTINCT output.id::float8 AS id
      FROM unnest(${sql.param(calls.map(({ id }) => id))}::bigint[], ${sql.param(calls.map(({ call }) => call))}::text[]) AS wanted (id, call)
      JOIN source_records output ON output.id = wanted.id
      JOIN source_records opened ON opened.stream_ref = output.stream_ref
        AND opened.id BETWEEN wanted.id - ${rowsBack} AND wanted.id - 1
        AND strpos(opened.payload, wanted.call) > 0
        AND opened.payload ~ '\\.t3[\\\\/]+[^"'' ]{0,80}attachments[\\\\/]'`,
    "objects",
  );
  return new Set(rows.map(({ id }) => id));
});

/** The parts without the digest of each image that the server does not hold, so nothing offers to open it. */
export const withHeldImages = Effect.fn("AgentImages.held")(function* <
  Row extends { readonly parts: ReadonlyArray<StoredPart> },
>(rows: ReadonlyArray<Row>) {
  const named = rows.flatMap(({ parts }) =>
    parts.flatMap((part) => (part.type === "image" && part.sha256 ? [part.sha256] : [])),
  );
  if (named.length === 0) return rows;
  const db = yield* Db;
  const held = new Set(
    (yield* db
      .select({ sha256: blobs.sha256 })
      .from(blobs)
      .leftJoin(blobsToMove, eq(blobsToMove.sha256, blobs.sha256))
      .where(
        sql`${inArray(blobs.sha256, named)} AND (${blobs.bytes} IS NOT NULL OR ${blobsToMove.sha256} IS NOT NULL)`,
      )).map(({ sha256 }) => sha256),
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

/**
 * Deletes the stored images that AGENT_IMAGES would leave out today. Images of a session that is not built yet
 * stay, because nothing says yet who put them in.
 */
export const deleteAgentImages = Effect.fn("AgentImages.delete")(function* (preview: boolean) {
  const db = yield* Db;
  const { agentImages } = yield* ServerConfig;
  if (agentImages === "all") return { images: 0, bytes: 0, kept: 0, keptBytes: 0 };
  // Looks at every message once, which takes longer than a request may.
  yield* db.execute(sql`SET LOCAL statement_timeout = 0`);
  yield* db.execute(sql`CREATE TEMP TABLE agent_images ON COMMIT DROP AS
    WITH users AS (
      SELECT DISTINCT digest #>> '{}' AS sha256
      FROM messages, jsonb_path_query(parts, '$.**.sha256') AS digest
      WHERE role = 'user'
    ), attached AS (
      SELECT DISTINCT image ->> 'sha256' AS sha256
      FROM messages m, jsonb_array_elements(m.parts) AS image, jsonb_array_elements(m.parts) AS result
      JOIN tool_executions t ON t.tool_key = result ->> 'toolKey'
      WHERE m.role = 'tool' AND m.parts @> '[{"type":"image"}]' AND image ->> 'type' = 'image'
        AND result ->> 'type' = 'tool_result' AND t.conversation_id = m.conversation_id
        AND t.input::text ~ '\\.t3[\\\\/]+[^"'' ]{0,80}attachments[\\\\/]'
    )
    SELECT b.sha256, b.bytes FROM blobs b
    WHERE b.bytes IS NOT NULL AND b.media_type LIKE 'image/%'
      AND NOT EXISTS (SELECT 1 FROM users WHERE users.sha256 = b.sha256)
      AND NOT EXISTS (SELECT 1 FROM attached WHERE attached.sha256 = b.sha256)
      AND NOT EXISTS (
        SELECT 1 FROM record_blobs rb
        JOIN source_records s ON s.id = rb.record_id
        LEFT JOIN conversations c ON c.provider = s.provider AND c.conversation_key = s.conversation_key
        LEFT JOIN dirty_conversations d ON d.provider = s.provider AND d.conversation_key = s.conversation_key
        WHERE rb.sha256 = b.sha256
          AND (s.provider <> ALL (${sql.param([...judged])}::text[]) OR c.id IS NULL OR d.provider IS NOT NULL))`);
  if (agentImages === "sample")
    yield* db.execute(
      sql`DELETE FROM agent_images WHERE ('x' || left(sha256, 4))::bit(16)::int % 10 = 0`,
    );
  const [found] = yield* db.execute<{
    images: number;
    bytes: number;
    kept: number;
    keptBytes: number;
  }>(
    sql`SELECT count(*) FILTER (WHERE a.sha256 IS NOT NULL)::float8 AS images,
        coalesce(sum(b.bytes) FILTER (WHERE a.sha256 IS NOT NULL), 0)::float8 AS bytes,
        count(*) FILTER (WHERE a.sha256 IS NULL)::float8 AS kept,
        coalesce(sum(b.bytes) FILTER (WHERE a.sha256 IS NULL), 0)::float8 AS "keptBytes"
      FROM blobs b LEFT JOIN agent_images a USING (sha256) WHERE b.bytes IS NOT NULL`,
    "objects",
  );
  if (!preview)
    yield* db
      .delete(recordBlobs)
      .where(sql`${recordBlobs.sha256} IN (SELECT sha256 FROM agent_images)`);
  return found ?? { images: 0, bytes: 0, kept: 0, keptBytes: 0 };
});
