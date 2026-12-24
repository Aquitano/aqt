import { expect, test } from "bun:test";

import {
  extractInlineBlobs,
  omitInlineImages,
  sha256Hex,
  type SourceRecordRow,
  StreamId,
} from "@aqt/turnstash-core";
import { Option } from "effect";

import { antigravityNormalizer, antigravitySource } from "../src/antigravity/index.ts";
import { timestampOf } from "../src/antigravity/proto.ts";
import {
  antigravityRows as records,
  antigravitySteps as transcript,
  antigravityStreams,
  protoInt as num,
} from "./samples.ts";
import { discover, normalizeWith, row, withFiles } from "./support.ts";

const { transcript: transcriptStream } = antigravityStreams();
const normalized = (rows: ReadonlyArray<SourceRecordRow>) =>
  normalizeWith(antigravityNormalizer)("cascade-1", rows);

test("an image-only step survives sync and normalization", () => {
  const uri = "data:image/svg+xml;charset=utf-8;base64,PHN2Zy8+";
  const source = JSON.stringify({ ...transcript[0], content: uri });
  const stored = extractInlineBlobs(omitInlineImages(source), new Set());
  const conversation = normalized([row(transcriptStream, 0, stored.payload)]);
  expect(conversation.messages[0]).toMatchObject({ role: "user", text: "[image]" });
});

test("a stream outside the conversation and brain directories has no conversation key", () => {
  const other = StreamId.make(`${sha256Hex("x")}/jsonl/other.jsonl`);
  expect(antigravityNormalizer.conversationKeyOf(other, "")).toEqual(Option.none());
});

test("transcript steps become messages and tools, usage rows become requests linked to their answer", () => {
  const conversation = normalized(records());
  expect(conversation.title).toBe("add a login page");
  expect(conversation.projectPath).toBe(
    process.platform === "win32" ? "C:\\Users\\dev\\proj x" : "/Users/dev/proj x",
  );
  expect(
    conversation.messages.map((message) => [message.messageKey, message.role, message.seq]),
  ).toEqual([
    ["s0", "user", 0],
    ["s1", "assistant", 1],
    ["s1:result", "tool", 2],
    ["s2", "assistant", 3],
    ["s2:result", "tool", 4],
    ["s3", "assistant", 5],
  ]);
  expect(conversation.messages[5]?.parts).toEqual([
    { type: "thinking", text: "plan first" },
    { type: "text", text: "Done, the page exists." },
  ]);
  expect(conversation.toolExecutions[1]).toEqual({
    toolKey: "s2",
    messageKey: "s2",
    name: "run_command",
    input: {},
    output: "Created At: 09:00\nOutput:\nok",
    status: "error",
    startedAt: "2026-09-21T09:00:05.000Z",
  });
  expect(conversation.requests).toEqual([
    {
      requestKey: "resp-1",
      messageKey: "s3",
      modelRaw: "gemini-3.5-flash-high",
      requestedAt: "2026-09-10T00:26:40.000Z",
      usage: {
        inputTokens: 18124,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 192,
        reasoningTokens: 47,
      },
      usageBasis: "reported",
    },
    {
      requestKey: "resp-2",
      modelRaw: "unknown",
      requestedAt: "2026-09-10T00:26:50.000Z",
      usage: {
        inputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 10,
        reasoningTokens: 3,
      },
      usageBasis: "reported",
    },
  ]);
  expect(conversation.startedAt).toBe("2026-09-10T00:26:40.000Z");
});

test("a timestamp past the Date range yields none instead of throwing", () => {
  const millis = 8_700_000_000_000_000;
  expect(
    timestampOf({ number: 4, wireType: 2, bytes: new Uint8Array(num(1, millis / 1000)) }),
  ).toBeUndefined();
  expect(timestampOf({ number: 4, wireType: 0, value: BigInt(millis) })).toBeUndefined();
});

test("a shorter copy of a transcript step does not replace the full one", () => {
  const truncated = JSON.stringify({ ...transcript[3], content: "Done" });
  const later = row(transcriptStream, 999, truncated, "2026-09-23T00:00:00.000Z");
  expect(normalized([...records(), later])).toEqual(normalized(records()));
});

test("discovery lists usage tables and the fullest transcript per conversation", () => {
  const logs = (id: string) => `brain/${id}/.system_generated/logs`;
  const files = [
    "conversations/a.db",
    "conversations/a.db-wal",
    "conversations/b.db",
    `${logs("a")}/transcript_full.jsonl`,
    `${logs("a")}/transcript.jsonl`,
    `${logs("b")}/transcript.jsonl`,
  ];
  return withFiles(Object.fromEntries(files.map((file) => [file, ""])), async (path) => {
    const descriptors = await discover(antigravitySource, { path, label: "antigravity-cli" });
    expect(
      descriptors.map((descriptor) =>
        descriptor.kind === "sqlite"
          ? `${descriptor.relativePath}#${descriptor.table}`
          : descriptor.relativePath,
      ),
    ).toEqual([
      "conversations/a.db#gen_metadata",
      `${logs("a")}/transcript_full.jsonl`,
      "conversations/b.db#gen_metadata",
      `${logs("b")}/transcript.jsonl`,
    ]);
  });
});
