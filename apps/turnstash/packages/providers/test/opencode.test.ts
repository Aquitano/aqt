import { expect, test } from "bun:test";

import {
  extractInlineBlobs,
  sha256Hex,
  type SourceDescriptor,
  type SourceRecordRow,
  type SourceRoot,
  streamIdOf,
} from "@aqt/turnstash-core";
import { Option } from "effect";

import { opencodeNormalizer, opencodeSource } from "../src/opencode/index.ts";
import store from "./fixtures/opencode/filestore.json";
import legacy from "./fixtures/opencode/legacy.json";
import v2 from "./fixtures/opencode/v2.json";
import { opencodeRow as sqliteRow, opencodeRows } from "./samples.ts";
import { discover, normalizeWith, row, trimWith, withFiles } from "./support.ts";

const machineA: SourceRoot = { path: "/home/dev/.local/share/opencode", label: "opencode" };
const machineB: SourceRoot = { path: "/Users/dev/.local/share/opencode", label: "opencode" };

const jsonDocument = (relativePath: string, document: Record<string, unknown>): SourceRecordRow =>
  row(
    streamIdOf({ kind: "json", root: machineA, relativePath }),
    0,
    JSON.stringify(document),
    "2026-09-20T10:00:00.000Z",
  );

const normalized = normalizeWith(opencodeNormalizer);

const conversationKey = (record: SourceRecordRow): string | null =>
  Option.getOrNull(opencodeNormalizer.conversationKeyOf(record.streamId, record.payload));

const at = (millis: number): string => new Date(millis).toISOString();

const v2Records = [
  sqliteRow("session_v2", v2.session_v2),
  sqliteRow("session_message", v2.assistant),
  sqliteRow("session_message", v2.user),
  sqliteRow("session_message", v2.idle),
];

const legacyRecords = opencodeRows();

test("migrated file-store parts and SQLite parts normalize exactly once", () => {
  const files = legacy.parts.map((part) =>
    jsonDocument(`storage/part/${part.message_id}/${part.id}.json`, {
      ...part.data,
      id: part.id,
      messageID: part.message_id,
      sessionID: part.session_id,
    }),
  );
  const expected = normalized(legacy.session.id, legacyRecords);
  for (const records of [
    [...files, ...legacyRecords],
    [...legacyRecords, ...files],
  ]) {
    expect(normalized(legacy.session.id, records)).toEqual(expected);
  }
});

const withDbPrefix = async (
  prefix: string | undefined,
  run: () => Promise<void>,
): Promise<void> => {
  const previous = process.env["OPENCODE_DB_PREFIX"];
  if (prefix === undefined) delete process.env["OPENCODE_DB_PREFIX"];
  else process.env["OPENCODE_DB_PREFIX"] = prefix;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env["OPENCODE_DB_PREFIX"];
    else process.env["OPENCODE_DB_PREFIX"] = previous;
  }
};

const dataDirectory = Object.fromEntries(
  [
    "opencode.db",
    "opencode.db-wal",
    "opencode.db-shm",
    "opencode-dev.db",
    "mimo.db",
    "other.db",
    "storage/session/prj_3333/ses_IIII9999.json",
    "storage/message/ses_IIII9999/msg_JJJJ0000.json",
    "storage/part/msg_JJJJ0000/prt_KKKK1111.json",
    "storage/todo/ses_IIII9999.json",
  ].map((file) => [file, "{}"]),
);

const databasesIn = (descriptors: ReadonlyArray<SourceDescriptor>) => [
  ...new Set(descriptors.filter((d) => d.kind === "sqlite").map((d) => d.relativePath)),
];

test("discovery lists the five tables per database and the file store documents", () =>
  withDbPrefix(undefined, () =>
    withFiles(dataDirectory, async (path) => {
      const descriptors = await discover(opencodeSource, { path, label: "opencode" });
      const tables = descriptors.filter((descriptor) => descriptor.kind === "sqlite");
      expect(databasesIn(descriptors)).toEqual(["opencode-dev.db", "opencode.db"]);
      expect(
        tables.filter((table) => table.relativePath === "opencode.db").map((table) => table.table),
      ).toEqual(["session_v2", "session_message", "session", "message", "part"]);
      expect(tables.every((table) => table.keyColumn === "id")).toBe(true);
      expect(
        descriptors.filter(({ kind }) => kind === "json").map(({ relativePath }) => relativePath),
      ).toEqual([
        "storage/session/prj_3333/ses_IIII9999.json",
        "storage/message/ses_IIII9999/msg_JJJJ0000.json",
        "storage/part/msg_JJJJ0000/prt_KKKK1111.json",
      ]);
    }),
  ));

test("the database prefix override picks a renamed fork and an empty value falls back", () =>
  withFiles(dataDirectory, async (path) => {
    const databases = async () =>
      databasesIn(await discover(opencodeSource, { path, label: "opencode" }));
    await withDbPrefix("mimo", async () => expect(await databases()).toEqual(["mimo.db"]));
    await withDbPrefix("", async () =>
      expect(await databases()).toEqual(["opencode-dev.db", "opencode.db"]),
    );
  }));

test("conversation keys come from the row's own id or from its session id", () => {
  expect(conversationKey(sqliteRow("session_v2", v2.session_v2))).toBe("ses_AAAA1111");
  expect(conversationKey(sqliteRow("session_message", v2.assistant))).toBe("ses_AAAA1111");
  expect(conversationKey(sqliteRow("session", legacy.session))).toBe("ses_EEEE5555");
  expect(
    conversationKey(
      sqliteRow("part", { id: "prt_0003", message_id: "msg_DDDD4444", session_id: "ses_EEEE5555" }),
    ),
  ).toBe("ses_EEEE5555");
  expect(
    conversationKey(jsonDocument("storage/message/ses_IIII9999/msg_JJJJ0000.json", store.message)),
  ).toBe("ses_IIII9999");
  expect(
    conversationKey({ ...sqliteRow("session_v2", v2.session_v2), payload: "{broken" }),
  ).toBeNull();
});

test("v2 messages keep seq order, pair their tools and bill reasoning inside output", () => {
  const conversation = normalized("ses_AAAA1111", v2Records);
  expect(conversation.title).toBe("Tidy the parser");
  expect(conversation.projectPath).toBe("/home/dev/projects/demo");
  expect(conversation.clientVersion).toBe("2.1.0");
  expect(conversation.startedAt).toBe(at(1789983314397));
  expect(conversation.endedAt).toBe(at(1789983315500));
  expect(
    conversation.messages.map((message) => [message.messageKey, message.role, message.seq]),
  ).toEqual([
    ["msg_USER0001", "user", 0],
    ["msg_BBBB2222", "assistant", 1],
    ["msg_IDLE0003", "system", 2],
  ]);
  const [user, assistant, idle] = conversation.messages;
  expect(user?.text).toBe("Fix the date parser");
  expect(idle?.parts).toEqual([
    {
      type: "opaque",
      kind: "idle",
      data: { outcome: "completed", time: { created: 1789983315500 } },
    },
  ]);
  expect(assistant?.parts).toEqual([
    { type: "thinking", text: "Check the parser first" },
    { type: "text", text: "Reading the parser now." },
    {
      type: "tool_call",
      toolKey: "call_CCCC3333",
      name: "read",
      input: { filePath: "/home/dev/projects/demo/parse.ts" },
    },
    {
      type: "tool_result",
      toolKey: "call_CCCC3333",
      output: "export const parseDate = () => null",
    },
    {
      type: "tool_call",
      toolKey: "call_DDDD4444",
      name: "mcp__linear__create_issue",
      input: { title: "Parser returns null" },
    },
    { type: "tool_result", toolKey: "call_DDDD4444", output: "rate limited", isError: true },
  ]);
  expect(conversation.toolExecutions).toEqual([
    {
      toolKey: "call_CCCC3333",
      messageKey: "msg_BBBB2222",
      name: "read",
      input: { filePath: "/home/dev/projects/demo/parse.ts" },
      output: "export const parseDate = () => null",
      status: "ok",
      startedAt: at(1789983315100),
      endedAt: at(1789983315200),
    },
    {
      toolKey: "call_DDDD4444",
      messageKey: "msg_BBBB2222",
      name: "mcp__linear__create_issue",
      input: { title: "Parser returns null" },
      output: "rate limited",
      status: "error",
      startedAt: at(1789983315300),
    },
  ]);
  expect(conversation.requests).toEqual([
    {
      requestKey: "msg_BBBB2222",
      messageKey: "msg_BBBB2222",
      modelRaw: "opencode-go/gpt-5.6-luna",
      routeHint: "opencode-go",
      requestedAt: at(1789983315000),
      usage: {
        inputTokens: 3,
        cacheReadTokens: 0,
        cacheWriteTokens: 2592,
        cacheWrite1hTokens: 0,
        outputTokens: 499,
        reasoningTokens: 432,
      },
      usageBasis: "reported",
      sourceRecordKey: "msg_BBBB2222",
    },
  ]);
});

test("v2 rows win over legacy rows carrying the same session id", () => {
  const collided = [
    ...v2Records,
    sqliteRow("session", { ...legacy.session, id: "ses_AAAA1111" }),
    sqliteRow("message", { ...legacy.assistantMessage, session_id: "ses_AAAA1111" }),
    ...legacy.parts.map((part) => sqliteRow("part", { ...part, session_id: "ses_AAAA1111" })),
  ];
  const conversation = normalized("ses_AAAA1111", collided);
  expect(conversation.messages.map((message) => message.messageKey)).toEqual([
    "msg_USER0001",
    "msg_BBBB2222",
    "msg_IDLE0003",
  ]);
  expect(conversation.requests.map((request) => request.requestKey)).toEqual(["msg_BBBB2222"]);
  expect(
    conversation.messages.some((message) => message.text.includes("Running the migration.")),
  ).toBe(false);
});

test("a shell command that exits nonzero failed, though OpenCode calls it completed", () => {
  const records = [
    ...legacyRecords.filter((record) => record.recordKey !== "prt_0003"),
    sqliteRow("part", {
      id: "prt_0003",
      message_id: "msg_DDDD4444",
      session_id: "ses_EEEE5555",
      data: {
        type: "tool",
        tool: "bash",
        callID: "call_HHHH8888",
        state: { status: "completed", output: "no such table", metadata: { exit: 2 } },
      },
    }),
  ];
  const conversation = normalized("ses_EEEE5555", records);
  expect(conversation.toolExecutions.map((tool) => tool.status)).toEqual(["error"]);
  expect(conversation.messages[1]?.parts.at(-1)).toMatchObject({
    type: "tool_result",
    isError: true,
  });
});

test("legacy messages join their part rows and price every step-finish", () => {
  const conversation = normalized("ses_EEEE5555", legacyRecords);
  expect(conversation.projectPath).toBe("/home/dev/projects/legacy");
  expect(conversation.messages.map((message) => [message.messageKey, message.role])).toEqual([
    ["msg_FFFF6666", "user"],
    ["msg_DDDD4444", "assistant"],
  ]);
  const assistant = conversation.messages[1];
  expect(assistant?.parentMessageKey).toBe("msg_FFFF6666");
  expect(assistant?.parts).toEqual([
    { type: "text", text: "Running the migration." },
    {
      type: "tool_call",
      toolKey: "call_HHHH8888",
      name: "bash",
      input: { command: "bun run migrate" },
    },
    { type: "tool_result", toolKey: "call_HHHH8888", output: "migrated 3 tables" },
  ]);
  expect(conversation.toolExecutions).toEqual([
    {
      toolKey: "call_HHHH8888",
      messageKey: "msg_DDDD4444",
      name: "bash",
      input: { command: "bun run migrate" },
      output: "migrated 3 tables",
      status: "ok",
      startedAt: at(1788554992000),
      endedAt: at(1788554993000),
    },
  ]);
  expect(
    conversation.requests.map((request) => [request.requestKey, request.modelRaw, request.usage]),
  ).toEqual([
    [
      "prt_0004",
      "github-copilot/claude-sonnet-4.5",
      {
        inputTokens: 500,
        cacheReadTokens: 10000,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 320,
        reasoningTokens: 120,
      },
    ],
    [
      "prt_0005",
      "github-copilot/claude-sonnet-4.5",
      {
        inputTokens: 342,
        cacheReadTokens: 4848,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 463,
        reasoningTokens: 200,
      },
    ],
  ]);
});

test("a tool call id repeated across or within messages gets a key of its own", () => {
  const later = {
    ...legacy.assistantMessage,
    id: "msg_DDDD5555",
    time_created: 1788554995000,
    data: { ...legacy.assistantMessage.data, time: { created: 1788554995000 } },
  };
  const read = (id: string, messageId: string) =>
    sqliteRow("part", {
      id,
      message_id: messageId,
      session_id: "ses_EEEE5555",
      data: {
        type: "tool",
        tool: "read",
        callID: "functions.read:0",
        state: { status: "completed", input: { filePath: "a.ts" }, output: "a" },
      },
    });
  const conversation = normalized("ses_EEEE5555", [
    sqliteRow("session", legacy.session),
    sqliteRow("message", legacy.userMessage),
    sqliteRow("message", legacy.assistantMessage),
    sqliteRow("message", later),
    read("prt_1000", "msg_DDDD4444"),
    read("prt_1001", "msg_DDDD5555"),
    read("prt_1002", "msg_DDDD5555"),
  ]);
  expect(conversation.toolExecutions.map((tool) => [tool.toolKey, tool.messageKey])).toEqual([
    ["functions.read:0", "msg_DDDD4444"],
    ["functions.read:0@msg_DDDD5555", "msg_DDDD5555"],
    ["functions.read:0@msg_DDDD5555#2", "msg_DDDD5555"],
  ]);
  expect(
    conversation.messages
      .find((message) => message.messageKey === "msg_DDDD5555")
      ?.parts.map((part) => ("toolKey" in part ? part.toolKey : part.type)),
  ).toEqual([
    "functions.read:0@msg_DDDD5555",
    "functions.read:0@msg_DDDD5555",
    "functions.read:0@msg_DDDD5555#2",
    "functions.read:0@msg_DDDD5555#2",
  ]);
});

test("file store documents normalize on their own", () => {
  const conversation = normalized("ses_IIII9999", [
    jsonDocument("storage/session/prj_3333/ses_IIII9999.json", store.session),
    jsonDocument("storage/message/ses_IIII9999/msg_JJJJ0000.json", store.message),
    jsonDocument("storage/part/msg_JJJJ0000/prt_KKKK1111.json", store.part),
  ]);
  expect(conversation.title).toBe("File store run");
  expect(conversation.projectPath).toBe("/home/dev/projects/archive");
  expect(conversation.clientVersion).toBe("1.1.36");
  expect(
    conversation.messages.map((message) => [message.messageKey, message.role, message.text]),
  ).toEqual([["msg_JJJJ0000", "assistant", "Archived answer."]]);
  expect(
    conversation.requests.map((request) => [
      request.requestKey,
      request.modelRaw,
      request.usage.outputTokens,
    ]),
  ).toEqual([["msg_JJJJ0000", "openai/gpt-4.1", 50]]);
});

test("the same rows seen from two machines collapse to the latest version", () => {
  const stale = {
    ...v2.assistant,
    time_updated: 1789983314900,
    data: {
      ...v2.assistant.data,
      tokens: { input: 3, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  };
  const conversation = normalized("ses_AAAA1111", [
    sqliteRow("session_v2", v2.session_v2),
    sqliteRow("session_message", v2.assistant),
    sqliteRow("session_v2", v2.session_v2, {
      root: machineB,
      observedAt: "2026-09-20T11:00:00.000Z",
    }),
    sqliteRow("session_message", stale, { root: machineB, observedAt: "2026-09-20T11:00:00.000Z" }),
  ]);
  expect(conversation.messages.map((message) => message.messageKey)).toEqual(["msg_BBBB2222"]);
  expect(conversation.toolExecutions.map((tool) => tool.toolKey)).toEqual([
    "call_CCCC3333",
    "call_DDDD4444",
  ]);
  expect(conversation.requests.map((request) => request.usage.outputTokens)).toEqual([499]);
});

test("a base64 data column decodes and unreadable rows are skipped", () => {
  const conversation = normalized("ses_AAAA1111", [
    sqliteRow("session_v2", v2.session_v2),
    sqliteRow("session_message", v2.assistant, { blob: true }),
    { ...sqliteRow("session_message", v2.user), payload: "{not json" },
    sqliteRow("session_message", {
      id: "msg_BAD0002",
      session_id: "ses_AAAA1111",
      type: "assistant",
      data: "@@@",
    }),
  ]);
  expect(conversation.messages.map((message) => message.messageKey)).toEqual(["msg_BBBB2222"]);
  expect(conversation.requests.map((request) => request.usage.outputTokens)).toEqual([499]);
});

test("a child session records its parent", () => {
  const conversation = normalized("ses_CHILD001", [
    sqliteRow("session_v2", { ...v2.session_v2, id: "ses_CHILD001", parent_id: "ses_AAAA1111" }),
    sqliteRow("session_message", {
      ...v2.assistant,
      id: "msg_CHILD002",
      session_id: "ses_CHILD001",
    }),
  ]);
  expect(conversation.conversationKey).toBe("ses_CHILD001");
  expect(conversation.parentConversationKey).toBe("ses_AAAA1111");
  expect(conversation.messages.map((message) => message.messageKey)).toEqual(["msg_CHILD002"]);
});

test("session rollups only stand in when no message reports usage", () => {
  const conversation = normalized("ses_AAAA1111", [sqliteRow("session_v2", v2.session_v2)]);
  expect(conversation.messages).toEqual([]);
  expect(conversation.requests).toEqual([
    {
      requestKey: "session-level",
      modelRaw: "opencode-go/gpt-5.6-luna",
      routeHint: "opencode-go",
      requestedAt: at(1789983314397),
      usage: {
        inputTokens: 6,
        cacheReadTokens: 0,
        cacheWriteTokens: 4314,
        cacheWrite1hTokens: 0,
        outputTokens: 512,
        reasoningTokens: 432,
      },
      usageBasis: "estimated",
      sourceRecordKey: "ses_AAAA1111",
    },
  ]);
  expect(
    normalized("ses_AAAA1111", v2Records).requests.map((request) => request.requestKey),
  ).toEqual(["msg_BBBB2222"]);
  const empty = {
    ...v2.session_v2,
    cost: 0,
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
  };
  expect(opencodeNormalizer.normalize("ses_AAAA1111", [sqliteRow("session_v2", empty)])).toBeNull();
});

test("a message without timestamps falls back to when the agent saw its row", () => {
  const untimed = {
    id: "msg_USER0001",
    session_id: "ses_AAAA1111",
    type: "user",
    seq: 4,
    data: { text: "Fix the date parser" },
  };
  const conversation = normalized("ses_AAAA1111", [sqliteRow("session_message", untimed)]);
  expect(conversation.messages.map((message) => message.createdAt)).toEqual([
    "2026-09-20T10:00:00.000Z",
  ]);
  expect(conversation.startedAt).toBe("2026-09-20T10:00:00.000Z");
});

const trim = trimWith(opencodeNormalizer);

test("trimming keeps row data as an object", () => {
  const trimmed = legacyRecords.map(trim);
  expect(legacyRecords.some((record) => record.payload.includes('"data":{'))).toBe(false);
  expect(trimmed.some((record) => record.payload.includes('"data":{'))).toBe(true);
});

test("a tie between two versions of a part picks the same one before and after trimming", () => {
  const [part] = legacy.parts;
  if (part === undefined) throw new Error("the fixture has no parts");
  const records = [
    ...legacyRecords.filter((record) => record.recordKey !== part.id),
    ...["a", "aB"].map((text) => sqliteRow("part", { ...part, data: { ...part.data, text } })),
  ];
  expect(normalized(legacy.session.id, records.map(trim))).toEqual(
    normalized(legacy.session.id, records),
  );
});

test("V2 attachments archive from text and BLOB columns and normalize images alongside other files", () => {
  const image = Buffer.alloc(1100, 255);
  for (const blob of [false, true]) {
    const user = sqliteRow(
      "session_message",
      {
        ...v2.user,
        data: {
          ...v2.user.data,
          files: [
            { mime: "image/png", data: image.toString("base64") },
            { mime: "text/plain", data: "plain words" },
            "unknown",
          ],
        },
      },
      { blob },
    );
    const archived = extractInlineBlobs(
      opencodeNormalizer.trim?.(user.streamId, user.payload) ?? user.payload,
    );
    expect([...archived.blobs]).toEqual([[sha256Hex(image), image]]);
    const conversation = normalized(v2.session_v2.id, [
      v2Records[0]!,
      { ...user, payload: archived.payload },
    ]);
    expect(conversation.messages[0]?.parts).toContainEqual({
      type: "image",
      mediaType: "image/png",
      sha256: sha256Hex(image),
    });
    expect(conversation.messages[0]?.parts).toContainEqual({
      type: "opaque",
      kind: "files",
      data: [{ mime: "text/plain", data: "plain words" }, "unknown"],
    });
  }
});
