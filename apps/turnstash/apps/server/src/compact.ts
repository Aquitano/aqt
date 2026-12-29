import type { ProviderId } from "@aqt/turnstash-core";
import { and, asc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";

import { lockConversations } from "./conversation-locks.ts";
import { Db, inTransaction } from "./db/client.ts";
import { conversations, messages, toolExecutions, transcriptBlocks } from "./db/schema.ts";
import { uuidValues } from "./db/sql.ts";
import { messageContent } from "./message-parts.ts";
import { packBlock, unpackBlock } from "./transcript-blocks.ts";

type Identity = {
  readonly id: string;
  readonly provider: ProviderId;
  readonly conversationKey: string;
};

// A pin or a new record can arrive between listing and packing. Repeat the check under
// the same lock used by ingest, normalization, bookmarks and deletion.
const candidates = (days: number, only?: string) =>
  Effect.flatMap(Db, (db) =>
    db
      .select({
        id: conversations.id,
        provider: conversations.provider,
        conversationKey: conversations.conversationKey,
      })
      .from(conversations)
      .where(
        and(
          only === undefined ? undefined : eq(conversations.id, only),
          sql`ended_at < now() - make_interval(days => ${days})
        AND message_count > 0
        AND NOT EXISTS (SELECT FROM bookmarks WHERE conversation_id = conversations.id)
        AND NOT EXISTS (SELECT FROM transcript_blocks WHERE conversation_id = conversations.id)
        AND NOT EXISTS (SELECT FROM dirty_conversations d
          WHERE d.provider = conversations.provider AND d.conversation_key = conversations.conversation_key)
        AND EXISTS (SELECT FROM source_records r
          WHERE r.provider = conversations.provider AND r.conversation_key = conversations.conversation_key)
        AND NOT EXISTS (SELECT FROM source_records r
          WHERE r.provider = conversations.provider AND r.conversation_key = conversations.conversation_key
            AND (r.segment_ref IS NULL OR r.ingested_at >= now() - make_interval(days => ${days})))`,
        ),
      )
      .orderBy(asc(conversations.endedAt), asc(conversations.id)),
  );

// Size in Postgres before fetching the bodies. Each block contains at most one page of rows,
// or less if a tool printed a long result. Leave an oversized conversation searchable.
const maxBytes = 8 * 1024 * 1024;
const groups = (rows: ReadonlyArray<{ readonly id: string; readonly bytes: number }>) => {
  const pages: Array<Array<string>> = [];
  let size = 0;
  for (const { id, bytes } of rows) {
    const page = pages.at(-1);
    if (!page || page.length >= 200 || size + bytes > maxBytes) {
      pages.push([id]);
      size = bytes;
    } else {
      page.push(id);
      size += bytes;
    }
  }
  return pages;
};

// The caller holds the lock until both the references and their blocks are committed.
export const packTranscript = Effect.fn("Transcripts.pack")(function* (id: string) {
  const db = yield* Db;
  const content = yield* db
    .select({
      id: messages.id,
      bytes: sql<number>`octet_length(json_build_array(id, text, parts)::text) + 128`,
    })
    .from(messages)
    .where(eq(messages.conversationId, id))
    .orderBy(asc(messages.seq));
  const tools = yield* db
    .select({
      id: toolExecutions.id,
      bytes: sql<number>`octet_length(json_build_array(id, input, output)::text) + 128`,
    })
    .from(toolExecutions)
    .where(eq(toolExecutions.conversationId, id))
    .orderBy(asc(toolExecutions.startedAt), asc(toolExecutions.toolKey));
  if (content.some((row) => row.bytes > maxBytes) || tools.some((row) => row.bytes > maxBytes))
    return false;

  let block = 0;
  for (const ids of groups(content)) {
    const where = and(eq(messages.conversationId, id), sql`id IN (${uuidValues(ids)})`);
    const rows = yield* db
      .select({ id: messages.id, text: messages.text, ...messageContent })
      .from(messages)
      .where(where)
      .orderBy(asc(messages.seq));
    // Keep the search-only suffix for restoration without retaining it on transcript reads.
    const page = rows.map(({ id: messageId, parts, body, text }) => ({
      id: messageId,
      parts,
      body,
      suffix: text.slice(body?.length ?? 0),
    }));
    const data = yield* packBlock(page, []);
    yield* db.insert(transcriptBlocks).values({ conversationId: id, block, data });
    yield* db.update(messages).set({ block, parts: [], text: "" }).where(where);
    block++;
  }
  for (const ids of groups(tools)) {
    const where = and(eq(toolExecutions.conversationId, id), sql`id IN (${uuidValues(ids)})`);
    const rows = yield* db
      .select({ id: toolExecutions.id, input: toolExecutions.input, output: toolExecutions.output })
      .from(toolExecutions)
      .where(where)
      .orderBy(asc(toolExecutions.startedAt), asc(toolExecutions.toolKey));
    const data = yield* packBlock([], rows);
    yield* db.insert(transcriptBlocks).values({ conversationId: id, block, data });
    yield* db.update(toolExecutions).set({ block, input: null, output: null }).where(where);
    block++;
  }
  return true;
});

const compactOne = Effect.fn("Transcripts.compactOne")(function* (
  identity: Identity,
  days: number,
) {
  yield* lockConversations([identity]);
  if ((yield* candidates(days, identity.id)).length === 0) return false;
  return yield* packTranscript(identity.id);
}, inTransaction);

export const compactTranscripts = Effect.fn("Transcripts.compact")(function* (
  days: number,
  apply: boolean,
  limit?: number,
) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 36500)
    return yield* Effect.die("expected 1 to 36500 days");
  const eligible = yield* candidates(days);
  let compacted = 0;
  if (apply)
    for (const row of eligible) {
      if (limit !== undefined && compacted >= limit) break;
      if (yield* compactOne(row, days)) compacted++;
    }
  return { candidates: eligible.length, compacted };
});

// Caller holds the conversation lock. Restore the exact stored columns, without reparsing,
// so old transcripts keep their meaning after parser changes. The foreign keys prevent
// dropping a block if even one row still refers to it.
export const restoreTranscript = Effect.fn("Transcripts.restore")(function* (id: string) {
  const db = yield* Db;
  const where = eq(transcriptBlocks.conversationId, id);
  const blocks = yield* db
    .select({ block: transcriptBlocks.block })
    .from(transcriptBlocks)
    .where(where);
  for (const { block } of blocks) {
    const [row] = yield* db
      .select()
      .from(transcriptBlocks)
      .where(and(where, eq(transcriptBlocks.block, block)));
    if (!row) return yield* Effect.die("missing transcript block");
    const page = yield* unpackBlock(row.data);
    if (page.messages.length > 0)
      yield* db.execute(sql`UPDATE messages m SET block = NULL, parts = p.parts, text = coalesce(p.body, '') || p.suffix
        FROM jsonb_to_recordset(${JSON.stringify(page.messages)}::jsonb) p(id uuid, parts jsonb, body text, suffix text)
        WHERE m.id = p.id AND m.conversation_id = ${id} AND m.block = ${block}`);
    if (page.tools.length > 0)
      yield* db.execute(sql`UPDATE tool_executions t SET block = NULL, input = p.input, output = p.output
        FROM jsonb_to_recordset(${JSON.stringify(page.tools)}::jsonb) p(id uuid, input jsonb, output text)
        WHERE t.id = p.id AND t.conversation_id = ${id} AND t.block = ${block}`);
  }
  if (blocks.length > 0) yield* db.delete(transcriptBlocks).where(where);
  return blocks.length;
});

export const restoreTranscripts = Effect.fn("Transcripts.restoreAll")(function* (
  apply: boolean,
  limit?: number,
) {
  const db = yield* Db;
  const rows = yield* db
    .select({
      id: conversations.id,
      provider: conversations.provider,
      conversationKey: conversations.conversationKey,
    })
    .from(conversations)
    .where(sql`EXISTS (SELECT FROM transcript_blocks WHERE conversation_id = conversations.id)`)
    .orderBy(asc(conversations.id));
  let restored = 0;
  if (apply)
    for (const row of rows) {
      if (limit !== undefined && restored >= limit) break;
      const count = yield* Effect.andThen(lockConversations([row]), restoreTranscript(row.id)).pipe(
        inTransaction,
      );
      if (count > 0) restored++;
    }
  return { candidates: rows.length, restored };
});
