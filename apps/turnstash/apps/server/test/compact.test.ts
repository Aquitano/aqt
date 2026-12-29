import { expect } from "bun:test";

import { sql } from "drizzle-orm";
import { Effect } from "effect";

import { createBookmark } from "../src/bookmarks.ts";
import { compactTranscripts, restoreTranscripts } from "../src/compact.ts";
import { deleteConversation, getMessages, getToolOutput } from "../src/conversations.ts";
import { Db } from "../src/db/client.ts";
import {
  conversations,
  dirtyConversations,
  sourceRecords,
  transcriptBlocks,
} from "../src/db/schema.ts";
import { exportMarkdown } from "../src/markdown-export.ts";
import { normalizeConversation } from "../src/normalize.ts";
import { search } from "../src/search.ts";
import { sealConversation } from "../src/segments.ts";
import {
  archiveClaude,
  claudeKey,
  claudeRecords,
  dbTest,
  edited,
  ingest,
  insertMessages,
  insertTools,
  rowCount,
  theConversation,
} from "./support.ts";

const oldArchive = Effect.gen(function* () {
  yield* archiveClaude;
  const db = yield* Db;
  const { id } = yield* theConversation;
  yield* db.update(conversations).set({ endedAt: sql`now() - interval '100 days'` });
  yield* db.update(sourceRecords).set({ ingestedAt: sql`now() - interval '100 days'` });
  return id;
});

const compact = compactTranscripts(90, true);

dbTest(
  "cold transcripts retain page boundaries, deferred results, links and exports until pinned",
  function* () {
    const id = yield* oldArchive;
    const output = "🐈".repeat(1100);
    const text = "ArchiveCompass 🚀";
    yield* insertMessages(id, [
      {
        seq: 100,
        messageKey: "ask",
        role: "user",
        text: `${text} ExtraSearchSuffix`,
        parts: [
          { type: "text", at: 0, length: Array.from(text).length },
          { type: "tool_call", toolKey: "late", name: "echo" },
        ],
      },
      ...Array.from({ length: 205 }, (_, i) => ({ seq: i + 101, messageKey: `answer-${i}` })),
      {
        seq: 306,
        messageKey: "done",
        parts: [{ type: "tool_result", toolKey: "late", output: null }],
      },
    ]);
    yield* insertTools(id, [
      { messageKey: "ask", toolKey: "late", input: { value: text }, output },
    ]);
    const hits = search({ q: "ArchiveCompass" }).pipe(Effect.map((result) => result.hits.length));
    const read = Effect.gen(function* () {
      const start = yield* getMessages(id, undefined, 15, { message: "ask" });
      const tail = yield* getMessages(id, undefined, 1, { tail: "true", view: "transcript" });
      const tool = tail.toolExecutions[0]!;
      expect(tool.outputDeferred).toBe(true);
      expect(tool.output).toBeNull();
      expect((yield* getToolOutput(tool.id)).output).toBe(output);
      const compactPage = yield* getMessages(id, undefined, 3, { before: "101", view: "compact" });
      const markdown = yield* exportMarkdown(id, {
        selection: { kind: "conversation" },
        includeTools: true,
      });
      return { start, tail, compactPage, markdown };
    });

    expect(yield* hits).toBe(1);
    expect((yield* compact).compacted).toBe(0);
    yield* sealConversation("claude", claudeKey, 7);
    const before = yield* read;
    expect(yield* compactTranscripts(90, false)).toEqual({ candidates: 1, compacted: 0 });
    expect(yield* hits).toBe(1);
    expect((yield* compact).compacted).toBe(1);
    expect(yield* hits).toBe(0);
    // Negative queries also match rows whose indexed content is empty.
    expect((yield* search({ q: "NOT absentword" })).hits).toEqual([]);
    expect(yield* read).toEqual(before);
    expect((yield* compact).compacted).toBe(0);
    const bookmark = yield* createBookmark({
      conversationId: id,
      target: { kind: "message", messageKey: "ask" },
    });
    expect(bookmark.excerpt).toBe(text);
    expect((yield* search({ q: "ExtraSearchSuffix" })).hits).toHaveLength(1);
    expect(yield* hits).toBe(1);
    expect(yield* read).toEqual(before);
    expect((yield* compact).compacted).toBe(0);
  },
);

dbTest("recent arrivals and pending changes keep old threads in search", function* () {
  const db = yield* Db;
  yield* oldArchive;
  yield* sealConversation("claude", claudeKey, 7);
  yield* db.update(sourceRecords).set({ ingestedAt: sql`now() - interval '8 days'` });
  expect((yield* compact).candidates).toBe(0);
  yield* db.update(sourceRecords).set({ ingestedAt: sql`now() - interval '100 days'` });
  yield* db.insert(dirtyConversations).values({ provider: "claude", conversationKey: claudeKey });
  expect((yield* compact).candidates).toBe(0);
});

dbTest("editing a sealed record makes the conversation searchable again", function* () {
  yield* oldArchive;
  yield* sealConversation("claude", claudeKey, 7);
  expect((yield* compact).compacted).toBe(1);
  const first = claudeRecords()[0]!;
  yield* ingest([edited(first, first.payload.replace("Read src/index.ts", "ArchiveCompass"))]);
  yield* normalizeConversation("claude", claudeKey);
  expect(yield* rowCount(transcriptBlocks)).toBe(0);
  expect((yield* search({ q: "ArchiveCompass" })).hits).toHaveLength(1);
});

dbTest(
  "a parser refresh keeps sealed threads compact, and deletion leaves no compressed copy",
  function* () {
    const id = yield* oldArchive;
    const page = getMessages(id, undefined, 200);
    const before = yield* page;
    yield* sealConversation("claude", claudeKey, 7);
    expect((yield* compact).compacted).toBe(1);
    expect((yield* restoreTranscripts(true)).restored).toBe(1);
    expect(yield* page).toEqual(before);
    expect((yield* compact).compacted).toBe(1);
    yield* normalizeConversation("claude", claudeKey);
    expect(yield* rowCount(transcriptBlocks)).toBeGreaterThan(0);
    expect(yield* page).toEqual(before);
    yield* deleteConversation(id);
    expect(yield* rowCount(transcriptBlocks)).toBe(0);
  },
);
