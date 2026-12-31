import { expect, test } from "bun:test";
import { join } from "node:path";

import { omitInlineBlobs, sha256Hex } from "@aqt/turnstash-core";
import { Option } from "effect";

import { piNormalizer, piSource } from "../src/pi/index.ts";
import {
  piRows as rowsOf,
  piSession as mainKey,
  piTranscript as mainTranscript,
} from "./samples.ts";
import { discover, fixtures, normalizeWith } from "./support.ts";

const project = "--Users-dev-Code-demo--";
const subagentKey = `${mainKey}/reviewer.jsonl`;
const subagentTranscript = `${project}/${subagentKey}`;
const metadataKey = "019bdb11-2200-7a01-8f55-aabbccddeeff";
const metadataTranscript = `${project}/2026-09-05T08-00-00.000Z_${metadataKey}.jsonl`;

const nth = <A>(items: ReadonlyArray<A>, index: number): A => {
  const item = items[index];
  if (item === undefined) throw new Error(`no item at ${index}`);
  return item;
};

const normalized = async (relativePath: string, conversationKey: string) =>
  normalizeWith(piNormalizer)(conversationKey, await rowsOf(relativePath));

test("discovery lists project transcripts and nested subagent transcripts", async () => {
  const sources = await discover(piSource, { path: join(fixtures, "pi/sessions"), label: "pi" });
  expect(sources.map((source) => source.relativePath)).toEqual([
    subagentTranscript,
    mainTranscript,
    metadataTranscript,
  ]);
  expect(sources.every((source) => source.kind === "jsonl")).toBe(true);
});

test("a subagent transcript is keyed by its path, and blank padding has no key", async () => {
  const rows = await rowsOf(subagentTranscript);
  const keys = rows.map((row) => piNormalizer.conversationKeyOf(row.streamId, row.payload));
  expect([...new Set(keys.map(Option.getOrNull))]).toEqual([subagentKey]);
  expect(piNormalizer.conversationKeyOf(nth(rows, 0).streamId, "  ")).toEqual(Option.none());
});

test("messages keep record order and content order, tool results are not messages", async () => {
  const conversation = await normalized(mainTranscript, mainKey);
  expect(conversation.title).toBe("Demo session");
  expect(conversation.projectPath).toBe("/Users/dev/Code/demo");
  expect(conversation.startedAt).toBe("2026-09-04T22:49:56.397Z");
  expect(conversation.endedAt).toBe("2026-09-04T22:51:40.500Z");
  expect(
    conversation.messages.map((message) => [
      message.messageKey,
      message.role,
      message.parentMessageKey,
    ]),
  ).toEqual([
    ["a845e857", "user", undefined],
    ["38a4e25b", "assistant", "a845e857"],
    ["9c1f2a30", "assistant", undefined],
    ["4ab09c77", "system", "9c1f2a30"],
    ["c0112233", "assistant", "4ab09c77"],
    ["d4455667", "assistant", "c0112233"],
  ]);
  const assistant = nth(conversation.messages, 1);
  expect(assistant.parts).toEqual([
    { type: "thinking", text: "check the directory first" },
    { type: "text", text: "Listing the demo files." },
    { type: "tool_call", toolKey: "call_AAAA1111", name: "bash", input: { command: "ls demo" } },
  ]);
  expect(assistant.text).toBe("check the directory first\nListing the demo files.\nbash");
  expect(nth(conversation.messages, 3).parts).toEqual([
    { type: "text", text: "the demo looks fine" },
    {
      type: "opaque",
      kind: "subagent-result",
      data: { id: "run-0001", status: "completed", title: "reviewer" },
    },
  ]);
});

test("an image keeps its type and size once its inline data is omitted", async () => {
  const rows = await rowsOf(mainTranscript);
  const prompt = nth(rows, 3);
  const line = JSON.stringify({
    type: "message",
    id: "a845e857",
    parentId: "e33d30e4",
    timestamp: "2026-09-04T22:50:10.126Z",
    message: {
      role: "user",
      content: [
        { type: "text", text: "list the demo files" },
        { type: "image", data: "iVBOR".padEnd(2000, "A"), mimeType: "image/png" },
      ],
    },
  });
  const withPrompt = (payload: string) =>
    piNormalizer.normalize(mainKey, rows.with(3, { ...prompt, payload }));
  const inline = withPrompt(line);
  expect(nth(inline?.messages ?? [], 0).parts).toContainEqual({
    type: "image",
    mediaType: "image/png",
    bytes: 1500,
  });
  const omitted = withPrompt(omitInlineBlobs(line));
  expect(nth(omitted?.messages ?? [], 0).parts).toContainEqual({
    type: "image",
    mediaType: "image/png",
    bytes: 1500,
    sha256: sha256Hex(Buffer.from("iVBOR".padEnd(2000, "A"), "base64")),
  });
});

test("tool executions pair a call with its result and keep an unanswered call open", async () => {
  const conversation = await normalized(mainTranscript, mainKey);
  expect(conversation.toolExecutions).toEqual([
    {
      toolKey: "call_AAAA1111",
      messageKey: "38a4e25b",
      name: "bash",
      input: { command: "ls demo" },
      output: "README.md\nmain.ts",
      status: "ok",
      startedAt: "2026-09-04T22:50:12.601Z",
      endedAt: "2026-09-04T22:50:13.342Z",
    },
    {
      toolKey: "call_BBBB2222",
      messageKey: "9c1f2a30",
      name: "subagent_spawn",
      input: {
        name: "reviewer",
        harness: "omp",
        prompt: "review the demo",
        reasoning_effort: "medium",
        working_dir: "/Users/dev/Code/demo",
      },
      output: null,
      status: "unknown",
      startedAt: "2026-09-04T22:50:20.947Z",
    },
    {
      toolKey: "call_CCCC3333",
      messageKey: "d4455667",
      name: "read",
      input: { path: "/Users/dev/Code/demo/missing.ts" },
      output: "no such file",
      status: "error",
      startedAt: "2026-09-04T22:51:40.100Z",
      endedAt: "2026-09-04T22:51:40.500Z",
    },
  ]);
});

test("requests report the 1h cache bucket, keep reasoning inside output and skip aborted turns", async () => {
  const conversation = await normalized(mainTranscript, mainKey);
  expect(conversation.requests.map((request) => request.requestKey)).toEqual([
    "resp-0001",
    "9c1f2a30",
    "resp-0002",
  ]);
  expect(nth(conversation.requests, 0)).toEqual({
    requestKey: "resp-0001",
    messageKey: "38a4e25b",
    modelRaw: "opencode-go/deepseek-v4-pro",
    routeHint: "opencode-go",
    requestedAt: "2026-09-04T22:50:12.601Z",
    usage: {
      inputTokens: 1636,
      cacheReadTokens: 6016,
      cacheWriteTokens: 64,
      cacheWrite1hTokens: 64,
      outputTokens: 223,
      reasoningTokens: 39,
    },
    usageBasis: "reported",
    sourceRecordKey: nth(await rowsOf(mainTranscript), 4).recordKey,
  });
});

test("a subagent transcript links its parent session and accepts string content", async () => {
  const conversation = await normalized(subagentTranscript, subagentKey);
  expect(conversation.parentConversationKey).toBe(mainKey);
  expect(conversation.title).toBeUndefined();
  expect(conversation.messages.map((message) => [message.role, message.text])).toEqual([
    ["user", "review the demo"],
    ["assistant", "the demo looks fine"],
  ]);
  expect(nth(conversation.requests, 0).modelRaw).toBe("anthropic/claude-sonnet-9");
});

test("a transcript holding only metadata is not a conversation", async () => {
  const rows = await rowsOf(metadataTranscript);
  expect(piNormalizer.normalize(metadataKey, rows)).toBeNull();
});
