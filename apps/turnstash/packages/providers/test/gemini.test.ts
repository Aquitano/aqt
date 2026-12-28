import { expect, test } from "bun:test";
import { join } from "node:path";

import { type SourceRecordRow, streamIdOf } from "@aqt/turnstash-core";
import { Option } from "effect";

import { geminiNormalizer } from "../src/gemini/normalize.ts";
import { geminiSource } from "../src/gemini/source.ts";
import { geminiBeta as betaPath, geminiRows } from "./samples.ts";
import { discover, fixtures, jsonlRows, normalizeWith } from "./support.ts";

const alphaPath = "3f2a9c1d/chats/session-alpha.json";
const normalized = normalizeWith(geminiNormalizer);

const edited = (records: ReadonlyArray<SourceRecordRow>, from: string, to: string) =>
  records.map((record) => ({ ...record, payload: record.payload.replace(from, to) }));

const alpha = async () => normalized("session-alpha-0001", await geminiRows(alphaPath));
const beta = async () => normalized(betaPath, await geminiRows(betaPath));

test("discovery takes session files under each project's chats and types them by content", async () => {
  const root = { path: join(fixtures, "gemini/tmp"), label: "tmp" };
  const descriptors = await discover(geminiSource, root);
  expect(descriptors.map((descriptor) => [descriptor.relativePath, descriptor.kind])).toEqual([
    [alphaPath, "json"],
    ["3f2a9c1d/chats/session-delta.jsonl", "json"],
    [betaPath, "jsonl"],
  ]);
});

test("the conversation key of a whole file is its sessionId, and unreadable lines have none", async () => {
  const keyOf = ({ streamId, payload }: Pick<SourceRecordRow, "streamId" | "payload">) =>
    geminiNormalizer.conversationKeyOf(streamId, payload);
  const [whole] = await geminiRows(alphaPath);
  expect(whole && keyOf(whole)).toEqual(Option.some("session-alpha-0001"));
  const [line] = await geminiRows(betaPath);
  expect(line && keyOf({ ...line, payload: "not json" })).toEqual(Option.none());
});

test("a whole-file session becomes ordered messages with the gemini ordinal fallback", async () => {
  const conversation = await alpha();
  expect(
    conversation.messages.map((message) => [message.messageKey, message.role, message.seq]),
  ).toEqual([
    ["u1", "user", 0],
    ["g1", "assistant", 1],
    ["u2", "user", 2],
    ["g2", "assistant", 3],
    ["idx-2", "assistant", 4],
    ["i1", "system", 5],
  ]);
  expect(conversation.title).toBe("add a retry to the fetch helper");
  expect(conversation.projectPath).toBe("3f2a9c1d");
  expect(conversation.startedAt).toBe("2026-05-16T10:00:00.000Z");
  expect(conversation.endedAt).toBe("2026-05-16T10:01:10.000Z");
});

test("message parts keep text, thoughts and tool calls, and array content is text too", async () => {
  const conversation = await alpha();
  const assistant = conversation.messages[1];
  expect(assistant?.parts).toEqual([
    { type: "text", text: "Reading the helper first." },
    { type: "thinking", text: "Plan\nRead the helper, then patch it." },
    { type: "tool_call", toolKey: "t1", name: "Read", input: { path: "src/fetch.ts" } },
    { type: "opaque", kind: "gemini_tool_prompt_tokens", data: 4 },
  ]);
  expect(assistant?.text).toBe(
    "Reading the helper first.\nPlan\nRead the helper, then patch it.\nRead",
  );
  expect(conversation.messages[2]?.parts).toEqual([
    { type: "text", text: "three attempts is enough" },
  ]);
});

test("tool executions pair with their call and stay open ended in both name casings", async () => {
  const conversation = await alpha();
  expect(conversation.toolExecutions).toEqual([
    {
      toolKey: "t1",
      messageKey: "g1",
      name: "Read",
      input: { path: "src/fetch.ts" },
      output: null,
      status: "ok",
      startedAt: "2026-05-16T10:00:05.000Z",
    },
    {
      toolKey: "t2",
      messageKey: "g2",
      name: "Bash",
      input: { command: "bun test" },
      output: null,
      status: "error",
      startedAt: "2026-05-16T10:01:05.000Z",
    },
  ]);
  expect((await beta()).toolExecutions.map((tool) => tool.name)).toEqual(["Read", "Bash"]);
});

test("a tool named after an Object.prototype member keeps its own name", async () => {
  const renamed = edited(await geminiRows(alphaPath), '"name": "read_file"', '"name": "toString"');
  const conversation = normalized("session-alpha-0001", renamed);
  expect(conversation.toolExecutions[0]?.name).toBe("toString");
});

test("usage subtracts cached input and bills thoughts as output", async () => {
  const conversation = await alpha();
  expect(conversation.requests.map((request) => request.requestKey)).toEqual(["g1", "g2", "idx-2"]);
  expect(conversation.requests[0]).toEqual({
    requestKey: "g1",
    messageKey: "g1",
    modelRaw: "gemini-3.1-pro-preview",
    requestedAt: "2026-05-16T10:00:05.000Z",
    usage: {
      inputTokens: 100,
      cacheReadTokens: 20,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 35,
      reasoningTokens: 5,
    },
    usageBasis: "reported",
    sourceRecordKey: "0",
  });
  expect((await beta()).requests[0]?.usage).toEqual({
    inputTokens: 150,
    cacheReadTokens: 50,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    outputTokens: 52,
    reasoningTokens: 12,
  });
});

test("a JSONL session folds $set into metadata and bills only complete gemini turns", async () => {
  const conversation = await beta();
  expect(conversation.conversationKey).toBe(betaPath);
  expect(conversation.messages.map((message) => message.messageKey)).toEqual([
    "u1",
    "g1",
    "g2",
    "g3",
    "g4",
  ]);
  expect(conversation.requests.map((request) => request.requestKey)).toEqual(["g1"]);
  expect(conversation.messages[2]?.createdAt).toBe("2026-05-16T11:00:00.000Z");
  expect(conversation.startedAt).toBe("2026-05-16T11:00:00.000Z");
  expect(conversation.endedAt).toBe("2026-05-16T11:02:00.000Z");
});

test("a re-appended message keeps its updated tools and usage exactly once", () => {
  const first = {
    id: "g1",
    timestamp: "2026-05-16T11:00:20.000Z",
    type: "gemini",
    content: "Reading the file.",
    model: "gemini-2.5-pro",
    tokens: { input: 100, output: 10 },
  };
  const last = {
    ...first,
    tokens: { input: 120, output: 20 },
    toolCalls: [{ id: "t1", name: "ReadFile", args: { path: "README.md" }, status: "success" }],
  };
  const text = [first, last].map((value) => JSON.stringify(value)).join("\n");
  const root = { path: "/Users/a/.gemini/tmp", label: "tmp" };
  const records = jsonlRows(streamIdOf({ kind: "jsonl", root, relativePath: betaPath }), text);
  for (const ordered of [records, [...records].reverse()]) {
    const conversation = normalized(betaPath, ordered);
    expect(conversation.messages).toHaveLength(1);
    expect(conversation.toolExecutions.map((tool) => [tool.toolKey, tool.name])).toEqual([
      ["t1", "Read"],
    ]);
    expect(conversation.requests).toHaveLength(1);
    expect(conversation.requests[0]?.usage).toMatchObject({ inputTokens: 120, outputTokens: 20 });
    expect(conversation.requests[0]?.sourceRecordKey).toBe(records[1]?.recordKey);
  }
});

test("a corrected timestamp from another machine revives a dropped request", async () => {
  const conversation = normalized(betaPath, [
    ...(await geminiRows(betaPath)),
    ...edited(
      await geminiRows(betaPath, "/home/b"),
      '"timestamp":"1999-01-01T00:00:00.000Z"',
      '"timestamp":"2026-05-16T11:01:45.000Z"',
    ),
  ]);
  expect(conversation.messages.map((message) => message.messageKey)).toEqual([
    "u1",
    "g1",
    "g2",
    "g3",
    "g4",
  ]);
  expect(conversation.requests.map((request) => request.requestKey)).toEqual(["g1", "g2"]);
  expect(conversation.messages[2]?.createdAt).toBe("2026-05-16T11:01:45.000Z");
});
