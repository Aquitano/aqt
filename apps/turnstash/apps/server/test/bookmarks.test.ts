import { expect } from "bun:test";

import { type BookmarkTarget, NotFound } from "@aqt/turnstash-api";
import {
  emptyUsage,
  type MessagePart,
  type NormalizedConversation,
  type NormalizedMessage,
  sha256Hex,
} from "@aqt/turnstash-core";
import { normalizers } from "@aqt/turnstash-providers";
import { Effect, Option, Schema } from "effect";

import { createBookmark, deleteBookmark, listBookmarks, updateBookmark } from "../src/bookmarks.ts";
import { deleteConversation, getMessages } from "../src/conversations.ts";
import { Db } from "../src/db/client.ts";
import {
  apiTokens,
  bookmarks,
  conversationTurns,
  dirtyConversations,
  messages,
} from "../src/db/schema.ts";
import { exportMarkdown } from "../src/markdown-export.ts";
import { normalizeConversation, queueStale } from "../src/normalize.ts";
import { workOnce } from "../src/worker.ts";
import {
  apiClient,
  dbTest,
  ingest,
  jsonBody,
  rowCount,
  theConversation,
  wireRecord,
} from "./support.ts";

const at = "2026-10-03T10:00:00.000Z";
const conversationKey = "bookmark-fixture";
const firstKey = "first](\nmessage";
const echo = { command: "echo ok" };

/** A conversation of the given messages, whose text is their only part unless they name others. */
const conversationOf = (
  rows: ReadonlyArray<
    Pick<NormalizedMessage, "messageKey" | "role" | "text"> & Partial<NormalizedMessage>
  >,
): NormalizedConversation => ({
  conversationKey,
  title: "Useful [answer]\n# heading",
  startedAt: at,
  endedAt: at,
  messages: rows.map((row, seq) => ({
    seq,
    createdAt: at,
    parts: [{ type: "text", text: row.text }],
    ...row,
  })),
  toolExecutions: [],
  requests: [],
});

const answerParts: ReadonlyArray<MessagePart> = [
  { type: "thinking", text: "private thinking" },
  { type: "text", text: "First answer\n\n```ts\nconst n = 1;\n```" },
  { type: "tool_call", toolKey: "tool-1", name: "shell", input: echo },
  { type: "tool_result", toolKey: "tool-1", output: null },
];
const normalized: NormalizedConversation = {
  ...conversationOf([
    { messageKey: "system", role: "system", text: "private system instructions" },
    { messageKey: firstKey, role: "user", text: "First question" },
    { messageKey: "answer", role: "assistant", text: "First answer", parts: answerParts },
    { messageKey: "second", role: "user", text: "Second question" },
    { messageKey: "last", role: "assistant", text: "Second answer" },
  ]),
  toolExecutions: [
    {
      toolKey: "tool-1",
      messageKey: "answer",
      name: "shell [output]",
      input: echo,
      output: "tool output\n```\ninside fence",
      status: "ok",
    },
  ],
};

let current = normalized;
const pi = {
  ...normalizers.pi,
  conversationKeyOf: () => Option.some(conversationKey),
  normalize: () => current,
};
const bookmarkTest = (
  name: string,
  body: (id: string) => ReturnType<Parameters<typeof dbTest>[1]>,
  conversation = normalized,
) =>
  dbTest(
    name,
    function* () {
      current = conversation;
      yield* ingest([wireRecord("pi", "fixture", "record", "{}")]);
      yield* workOnce();
      const { id } = yield* theConversation;
      yield* Effect.gen(() => body(id));
    },
    { overrides: { pi } },
  );

const save = (conversationId: string, target: BookmarkTarget, note?: string) =>
  createBookmark({ conversationId, target, ...(note === undefined ? {} : { note }) });

bookmarkTest(
  "messages share repeated text and inputs with search and tool storage, and read back intact",
  function* (id) {
    const db = yield* Db;
    const stored = JSON.stringify(yield* db.select({ parts: messages.parts }).from(messages));
    expect(stored).not.toContain("First question");
    expect(stored).not.toContain("echo ok");
    const page = yield* getMessages(id, undefined, 10);
    expect(page.items.map(({ parts }) => parts)).toEqual(
      normalized.messages.map(({ parts }) => parts),
    );
    const { markdown } = yield* exportMarkdown(id, {
      selection: { kind: "conversation" },
      includeTools: true,
    });
    expect(markdown).toContain("echo ok");
    expect(markdown).toContain("First question");
  },
);

bookmarkTest(
  "bookmarks deduplicate targets, update notes, paginate and delete once",
  function* (id) {
    const saved = yield* save(id, { kind: "turn", messageKey: "system" }, "Useful fix");
    const again = yield* save(id, { kind: "turn", messageKey: "system" }, "Useful fix");
    expect(again.id).toBe(saved.id);
    expect((yield* listBookmarks({})).items).toHaveLength(1);
    expect((yield* updateBookmark(saved.id, "Updated note")).note).toBe("Updated note");
    yield* save(id, { kind: "conversation" });
    yield* save(id, { kind: "message", messageKey: "last" });
    const page = yield* listBookmarks({ conversationId: id, limit: 2 });
    expect(page.items).toHaveLength(2);
    const rest = yield* listBookmarks({ cursor: page.nextCursor!, limit: 2 });
    expect(rest.items).toHaveLength(1);
    yield* deleteBookmark(saved.id);
    expect(yield* deleteBookmark(saved.id).pipe(Effect.flip)).toBeInstanceOf(NotFound);
  },
);

bookmarkTest(
  "bookmarks survive reprocessing and are hidden once their target disappears",
  function* (id) {
    const turn = yield* save(id, { kind: "turn", messageKey: "system" }, "Useful fix");
    const message = yield* save(id, { kind: "message", messageKey: "last" });
    yield* normalizeConversation("pi", conversationKey);
    expect((yield* listBookmarks({})).items.find((item) => item.id === turn.id)).toMatchObject({
      note: "Useful fix",
      available: true,
    });
    current = { ...normalized, messages: normalized.messages.slice(0, -1) };
    yield* normalizeConversation("pi", conversationKey);
    expect((yield* listBookmarks({})).items.map((item) => item.id)).not.toContain(message.id);
  },
);

bookmarkTest("deleting a conversation deletes its bookmarks", function* (id) {
  yield* save(id, { kind: "conversation" });
  yield* deleteConversation(id);
  expect(yield* rowCount(bookmarks)).toBe(0);
});

bookmarkTest(
  "Markdown exports selected turns and messages with safe source links, preserved code and opt-in tool output",
  function* (id) {
    const sourceOrigin = "https://turnstash.test";
    const { markdown: whole } = yield* exportMarkdown(id, {
      selection: { kind: "conversation" },
      sourceOrigin,
    });
    expect(whole).toContain("# Useful \\[answer\\] \\# heading");
    expect(whole).toContain("Second answer");
    for (const excluded of ["private system", "private thinking", "tool output", "echo ok"])
      expect(whole).not.toContain(excluded);
    const { markdown: turn } = yield* exportMarkdown(id, {
      selection: { kind: "turns", messageKeys: [firstKey] },
      sourceOrigin,
    });
    expect(turn).toContain("First question");
    expect(turn).toContain("First answer\n\n```ts\nconst n = 1;\n```");
    expect(turn).not.toContain("Second question");
    expect(turn).not.toContain("Second answer");
    expect(turn).toContain(`${sourceOrigin}/conversations/${id}?message=first%5D%28%0Amessage`);
    const { markdown: selected } = yield* exportMarkdown(id, {
      selection: { kind: "messages", messageKeys: ["answer"] },
      includeTools: true,
    });
    for (const excluded of ["First question", "private thinking", "Tool output: shell"])
      expect(selected).not.toContain(excluded);
    expect(selected).toContain(
      '"command": "echo ok"\n}\n```\n\n````\ntool output\n```\ninside fence\n````',
    );
    const missing = yield* exportMarkdown(id, {
      selection: { kind: "messages", messageKeys: ["missing"] },
    }).pipe(Effect.flip);
    expect(missing._tag).toBe("BadRequest");
  },
);

bookmarkTest(
  "selected turn exports retain interleaved subagent messages and backfill archived ownership",
  function* (id) {
    const db = yield* Db;
    const ownership = Effect.map(
      db.select({ turn: messages.turnIndex }).from(messages).orderBy(messages.seq),
      (rows) => rows.map(({ turn }) => turn),
    );
    const exportTurn = (messageKey: string) =>
      Effect.map(
        exportMarkdown(id, { selection: { kind: "turns", messageKeys: [messageKey] } }),
        ({ markdown }) => markdown,
      );
    expect(yield* ownership).toEqual([0, 0, 1, 1, 0, 0]);
    const first = yield* exportTurn("m0");
    for (const included of ["Delegate the first task", "Delegated prompt", "Delegated answer"])
      expect(first).toContain(included);
    expect(first).not.toContain("Second top-level");
    const second = yield* exportTurn("m2");
    expect(second).toContain("Second top-level prompt");
    expect(second).toContain("Second top-level answer");
    expect(second).not.toContain("Delegated");
    yield* db.update(messages).set({ turnIndex: null });
    yield* db.update(conversationTurns).set({ analysisVersion: 2 });
    expect((yield* exportTurn("m0").pipe(Effect.flip))._tag).toBe("BadRequest");
    expect(yield* queueStale()).toBe(1);
    expect(yield* rowCount(dirtyConversations)).toBe(1);
    yield* normalizeConversation("pi", conversationKey);
    expect(yield* ownership).toEqual([0, 0, 1, 1, 0, 0]);
  },
  {
    ...conversationOf([
      { messageKey: "m0", role: "user", text: "Delegate the first task" },
      {
        messageKey: "m1",
        role: "assistant",
        text: "",
        parts: [
          {
            type: "tool_call",
            toolKey: "spawn",
            name: "Agent",
            input: { prompt: "Delegated prompt" },
          },
        ],
      },
      { messageKey: "m2", role: "user", text: "Second top-level prompt" },
      { messageKey: "m3", role: "assistant", text: "Second top-level answer" },
      { messageKey: "m4", role: "user", text: "Delegated prompt", parentMessageKey: "m1" },
      { messageKey: "m5", role: "assistant", text: "Delegated answer", parentMessageKey: "m4" },
    ]),
    requests: ["m1", "m3", "m5"].map((messageKey) => ({
      messageKey,
      requestKey: messageKey,
      modelRaw: "test-model",
      requestedAt: at,
      usage: emptyUsage,
      usageBasis: "reported",
    })),
  },
);

bookmarkTest(
  "bookmark routes enforce read/admin scopes and reject invalid targets and source origins",
  function* (conversationId) {
    const db = yield* Db;
    yield* db.insert(apiTokens).values([
      { name: "read", tokenHash: sha256Hex("reader"), scopes: ["read"] },
      { name: "admin", tokenHash: sha256Hex("scoped-admin"), scopes: ["admin"] },
      { name: "none", tokenHash: sha256Hex("unscoped"), scopes: [] },
    ]);
    const request = yield* apiClient();
    const target = (kind: string, messageKey: string) => ({
      conversationId,
      target: { kind, messageKey },
    });
    const created = yield* request("POST", "/bookmarks", target("message", "answer"));
    const { id } = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
      yield* jsonBody(created),
    );
    const exportPath = `/conversations/${conversationId}/export`;
    for (const [status, token, method, path, body] of [
      [200, "reader", "GET", "/bookmarks"],
      [200, "scoped-admin", "GET", "/bookmarks"],
      [200, "scoped-admin", "POST", "/bookmarks", target("message", "answer")],
      [401, "unscoped", "GET", "/bookmarks"],
      [401, "unscoped", "POST", "/bookmarks", target("message", "answer")],
      [401, "token-a", "GET", "/bookmarks"],
      [401, "reader", "POST", "/bookmarks", target("message", "answer")],
      [404, "admin-secret", "POST", "/bookmarks", target("message", "missing")],
      [400, "admin-secret", "POST", "/bookmarks", target("turn", "answer")],
      [401, "reader", "PATCH", `/bookmarks/${id}`, { note: "edit" }],
      [401, "reader", "DELETE", `/bookmarks/${id}`],
      [200, "admin-secret", "PATCH", `/bookmarks/${id}`, { note: "edit" }],
      [204, "admin-secret", "DELETE", `/bookmarks/${id}`],
      [
        200,
        "reader",
        "POST",
        exportPath,
        { selection: { kind: "messages", messageKeys: ["answer"] } },
      ],
      [
        400,
        "reader",
        "POST",
        exportPath,
        { selection: { kind: "conversation" }, sourceOrigin: "javascript:bad" },
      ],
    ] as const) {
      const response = yield* request(method, path, body, token);
      expect([token, method, path, response.status]).toEqual([token, method, path, status]);
    }
  },
);
