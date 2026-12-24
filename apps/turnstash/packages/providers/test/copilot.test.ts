import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { type NormalizedConversation, type SourceRecordRow, streamIdOf } from "@aqt/turnstash-core";
import { Option } from "effect";

import { copilotNormalizer, copilotSource } from "../src/copilot/index.ts";
import store from "./fixtures/copilot/session-store.json";
import {
  copilotEvents,
  copilotJournal,
  copilotRow,
  copilotRows,
  copilotSession as sessionId,
} from "./samples.ts";
import { discover, jsonlRows, normalizeWith, row, withFiles } from "./support.ts";

const observedAt = "2026-05-22T09:00:00.000Z";
const journal = await copilotJournal();
const tableRecord = copilotRow();

const normalized = (records: ReadonlyArray<SourceRecordRow>) =>
  normalizeWith(copilotNormalizer)(sessionId, records);

const requestOf = (conversation: NormalizedConversation, requestKey: string) =>
  conversation.requests.find((request) => request.requestKey === requestKey);

test("discovery lists journals and only the store tables the database actually has", () =>
  withFiles(
    {
      [`session-state/${copilotEvents}`]: "{}\n",
      [`session-state/${sessionId}/workspace.yaml`]: "id: session\n",
      "vscode/notes.db": "not a database",
    },
    async (directory) => {
      const narrow = new Database(join(directory, "session-store.db"), { create: true });
      narrow.run("CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT)");
      narrow.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL)");
      narrow.run("CREATE TABLE checkpoints (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL)");
      narrow.close();
      const wide = new Database(join(directory, "vscode/session-store.db"), { create: true });
      wide.run(
        "CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT, model TEXT)",
      );
      wide.close();

      const journals = { path: join(directory, "session-state"), label: "copilot-cli-sessions" };
      expect(await discover(copilotSource, journals)).toEqual([
        { kind: "jsonl", root: journals, relativePath: copilotEvents },
      ]);
      for (const [path, label, tables] of [
        [directory, "copilot-cli-store", ["sessions", "turns"]],
        [join(directory, "vscode"), "copilot-vscode-store", ["assistant_usage_events"]],
      ] as const) {
        const root = { path, label };
        expect(await discover(copilotSource, root)).toEqual(
          tables.map((table) => ({
            kind: "sqlite",
            root,
            relativePath: "session-store.db",
            table,
            keyColumn: "id",
          })),
        );
      }
    },
  ));

test("legacy CLI journals are discovered and use the initial selected model", () => {
  const legacy =
    [
      { type: "session.start", timestamp: observedAt, data: { selectedModel: "gpt-5.1" } },
      { type: "user.message", timestamp: observedAt, data: { content: "Explain the build" } },
      {
        type: "assistant.message",
        timestamp: observedAt,
        data: { messageId: "answer", content: "Run the build command." },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n") + "\n";
  return withFiles({ [`${sessionId}.jsonl`]: legacy }, async (path) => {
    const [descriptor, ...others] = await discover(copilotSource, {
      path,
      label: "copilot-cli-sessions",
    });
    if (descriptor === undefined) throw new Error("expected legacy journal");
    expect(others).toEqual([]);
    const streamId = streamIdOf(descriptor);
    expect(copilotNormalizer.conversationKeyOf(streamId, "")).toEqual(Option.some(sessionId));
    const conversation = normalized(jsonlRows(streamId, legacy));
    expect(conversation.messages.map((message) => message.text)).toEqual([
      "Explain the build",
      "Run the build command.",
    ]);
    expect(conversation.requests[0]?.modelRaw).toBe("gpt-5.1");
  });
});

test("conversation keys come from the store's session columns", () => {
  const key = (record: SourceRecordRow) =>
    Option.getOrNull(copilotNormalizer.conversationKeyOf(record.streamId, record.payload));
  expect(key(tableRecord("sessions", store.session))).toBe(sessionId);
  expect(key(tableRecord("turns", store.turns[0] ?? {}))).toBe(sessionId);
  expect(key(tableRecord("checkpoints", { id: 9, session_id: sessionId }))).toBeNull();
});

test("the journal becomes messages, parts and paired tool executions", () => {
  const conversation = normalized(journal);
  expect(conversation.title).toBeUndefined();
  expect(conversation.projectPath).toBe("/work/demo-app");
  expect(conversation.gitBranch).toBe("main");
  expect(conversation.clientVersion).toBe("1.0.12");
  expect(conversation.startedAt).toBe("2026-05-21T11:20:44.063Z");
  expect(conversation.endedAt).toBe("2026-05-21T11:50:00.000Z");
  expect(conversation.messages.map((message) => message.messageKey)).toEqual([
    "user:i-0001",
    "assistant:m-0001",
    "tool:call_0001:result",
    "assistant:m-0002",
    "error:e-0011",
    "compaction:e-0013",
    "user:i-0002",
    "assistant:m-0003",
  ]);
  expect(conversation.messages[1]?.parts).toEqual([
    { type: "thinking", text: "Read the build log before guessing." },
    {
      type: "tool_call",
      toolKey: "tool:call_0001",
      name: "bash",
      input: { command: "tail -n 40 build.log", description: "read the build log" },
    },
  ]);
  expect(conversation.messages[2]?.role).toBe("tool");
  expect(conversation.toolExecutions).toEqual([
    {
      toolKey: "tool:call_0001",
      messageKey: "assistant:m-0001",
      name: "bash",
      input: { command: "tail -n 40 build.log", description: "read the build log" },
      output: "error: missing module demo-utils in packages/api",
      status: "ok",
      startedAt: "2026-05-21T11:21:39.980Z",
      endedAt: "2026-05-21T11:21:40.938Z",
    },
  ]);
});

test("a skill's context message keeps a key apart from the prompt that invoked it", () => {
  const skill = JSON.stringify({
    type: "user.message",
    id: "e-0100",
    parentId: "e-0004",
    timestamp: "2026-05-21T11:21:27.000Z",
    data: { content: '<skill-context name="demo">', source: "skill-demo", interactionId: "i-0001" },
  });
  const conversation = normalized(
    journal.flatMap((record, index) =>
      index === journal.length - 1 ? [record, row(record.streamId, 1_000_000, skill)] : [record],
    ),
  );
  const keys = conversation.messages.map((message) => message.messageKey);
  expect(keys.slice(0, 3)).toEqual(["user:i-0001", "user:e-0100", "assistant:m-0001"]);
  expect(new Set(keys).size).toBe(keys.length);
});

test("without a store the journal outputs stand and the rollup legs add only what they still claim", () => {
  const conversation = normalized(journal);
  expect(conversation.requests.map((request) => request.requestKey)).toEqual([
    "request:m-0001",
    "request:m-0002",
    "request:m-0003",
    "shutdown:gpt-5-mini:0",
    "shutdown:gpt-5-mini:1",
  ]);
  const first = requestOf(conversation, "request:m-0001");
  expect(first?.modelRaw).toBe("gpt-5-mini");
  expect(first?.usageBasis).toBe("reported");
  expect(first?.usage).toEqual({
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 873,
    reasoningTokens: 0,
  });
  const leg = requestOf(conversation, "shutdown:gpt-5-mini:0");
  expect(leg?.usageBasis).toBe("cumulative_delta");
  expect(leg?.usage).toEqual({
    inputTokens: 17300,
    cacheReadTokens: 34128,
    cacheWriteTokens: 500,
    cacheWrite1hTokens: 0,
    outputTokens: 0,
    reasoningTokens: 120,
  });
  expect(requestOf(conversation, "shutdown:gpt-5-mini:1")?.usage).toEqual({
    inputTokens: 3000,
    cacheReadTokens: 6000,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  });
});

test("store rows fold their input and cache into the message they belong to and retire the leg", async () => {
  const conversation = normalized(await copilotRows());
  expect(requestOf(conversation, "request:m-0001")?.usage).toEqual({
    inputTokens: 15800,
    cacheReadTokens: 16128,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 873,
    reasoningTokens: 0,
  });
  expect(requestOf(conversation, "request:m-0002")?.usage).toEqual({
    inputTokens: 1500,
    cacheReadTokens: 18000,
    cacheWriteTokens: 500,
    cacheWrite1hTokens: 0,
    outputTokens: 646,
    reasoningTokens: 120,
  });
  expect(requestOf(conversation, "shutdown:gpt-5-mini:0")).toBeUndefined();
  expect(conversation.requests.filter((request) => request.usage.outputTokens > 0).length).toBe(3);
});

test("rows with no journal message of their own become requests and keep their output", () => {
  const conversation = normalized([
    ...journal,
    tableRecord("assistant_usage_events", store.unpaired),
    tableRecord("assistant_usage_events", store.compaction),
  ]);
  const unpaired = conversation.requests.find((request) =>
    request.requestKey.startsWith("store:4713:"),
  );
  expect(unpaired?.messageKey).toBeUndefined();
  expect(unpaired?.usage).toEqual({
    inputTokens: 1000,
    cacheReadTokens: 4000,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 500,
    reasoningTokens: 0,
  });
  const compaction = conversation.requests.find((request) =>
    request.requestKey.startsWith("store:4714:"),
  );
  expect(compaction?.usage.inputTokens).toBe(10000);
  expect(compaction?.usage.outputTokens).toBe(1200);
});

test("store metadata alone is not a conversation, but its turns are", () => {
  const sessionRecord = tableRecord("sessions", store.session);
  expect(copilotNormalizer.normalize(sessionId, [sessionRecord])).toBeNull();
  const conversation = normalized([
    sessionRecord,
    ...store.turns.map((turn) => tableRecord("turns", turn)),
  ]);
  expect(conversation.title).toBe("Nightly build failure");
  expect(conversation.projectPath).toBe("/work/demo-app");
  expect(conversation.messages.map((message) => message.messageKey)).toEqual([
    "turn:1:user",
    "turn:1:assistant",
    "turn:2:user",
    "turn:2:assistant",
  ]);
  expect(conversation.messages[0]?.createdAt).toBe("2026-05-21T11:21:55.000Z");
  expect(conversation.requests).toEqual([]);
});
