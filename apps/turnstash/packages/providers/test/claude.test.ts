import { expect, test } from "bun:test";
import { join } from "node:path";

import {
  type HostEnv,
  omitInlineImages,
  sha256Hex,
  type SourceDescriptor,
  type SourceRecordRow,
  type SourceRoot,
  streamIdOf,
} from "@aqt/turnstash-core";
import { Option, type Schema } from "effect";

import { claudeNormalizer, claudeSource } from "../src/claude/index.ts";
import { claudeStateFiles } from "../src/claude/source.ts";
import { claudeFiles, claudeRows, claudeSession as session } from "./samples.ts";
import {
  discover,
  fileRows,
  fixtures as allFixtures,
  jsonlRows,
  normalizeWith,
  row,
  trimWith,
} from "./support.ts";

const fixtures = join(allFixtures, "claude");
const configRoot: SourceRoot = { path: join(fixtures, "config"), label: "Claude Code" };
const desktopRoot: SourceRoot = { path: join(fixtures, "desktop"), label: "Claude Desktop" };
const workflowTranscript = `projects/example-slug/${session}/subagents/workflows/wf_9999999-aaa/agent-bbbbbbbbbbbbbbbbb.jsonl`;
const streamId = streamIdOf({
  kind: "jsonl",
  root: configRoot,
  relativePath: claudeFiles.transcript,
});

const normalize = normalizeWith(claudeNormalizer);
const normalized = async () => normalize(session, await claudeRows());
const normalizedRecord = (record: Readonly<Record<string, Schema.Json>>) =>
  normalize(session, [row(streamId, 0, JSON.stringify({ sessionId: session, ...record }))]);

const pathsOf = (sources: ReadonlyArray<SourceDescriptor>) =>
  sources.map((source) => source.relativePath);

const host = (env: HostEnv["env"]): HostEnv => ({ os: "darwin", home: "/home/dev", env });

test("discover lists transcripts, subagents and meta sidecars but skips the rest", async () => {
  expect(pathsOf(await discover(claudeSource, configRoot))).toEqual([
    ...Object.values(claudeFiles),
    workflowTranscript,
  ]);
  expect(pathsOf(await discover(claudeSource, desktopRoot))).toEqual([
    "app-1/ws-1/local_22222222-2222-4222-8222-222222222222/.claude/projects/desktop-slug/22222222-2222-4222-8222-222222222222.jsonl",
  ]);
});

test("the conversation key is the record sessionId, falling back to the path", async () => {
  const keyOf = (record: SourceRecordRow) =>
    claudeNormalizer.conversationKeyOf(record.streamId, record.payload);
  const [workflow] = await fileRows(configRoot.path, configRoot, workflowTranscript);
  expect(workflow && keyOf(workflow)).toEqual(Option.some("33333333-3333-4333-8333-333333333333"));
  const [meta] = await fileRows(configRoot.path, configRoot, claudeFiles.subagentMeta);
  expect(meta && keyOf({ ...meta, payload: "not json" })).toEqual(Option.some(session));
  const orphan = streamIdOf({
    kind: "jsonl",
    root: configRoot,
    relativePath: "projects/example-slug/notes.jsonl",
  });
  expect(claudeNormalizer.conversationKeyOf(orphan, "{}")).toEqual(Option.none());
});

test("messages keep byte order, pair tool calls with results and carry conversation metadata", async () => {
  const conversation = await normalized();
  expect(conversation.messages.map((message) => message.role)).toEqual([
    "user",
    "assistant",
    "tool",
    "assistant",
    "tool",
    "system",
    "system",
    "assistant",
    "user",
    "assistant",
  ]);
  expect(conversation.messages[5]?.createdAt).toBe("2026-09-21T09:00:01.000Z");
  expect(conversation.messages[5]?.parts[0]).toEqual({
    type: "opaque",
    kind: "attachment:hook_success",
    data: expect.objectContaining({ hookName: "PostToolUse" }),
  });
  expect(conversation.toolExecutions).toEqual([
    {
      toolKey: "toolu_0000000000000000000001",
      messageKey: "msg_0000000000000000000001",
      name: "Read",
      input: { file_path: "/home/dev/project/src/index.ts" },
      output: "export const run = () => 0\n",
      status: "ok",
      startedAt: "2026-09-21T09:00:04.100Z",
      endedAt: "2026-09-21T09:00:04.620Z",
    },
    {
      toolKey: "toolu_0000000000000000000002",
      messageKey: "msg_0000000000000000000002",
      name: "Agent",
      input: { subagent_type: "Explore", description: "look up the config loader" },
      output: "The loader lives in src/config.ts",
      status: "ok",
      startedAt: "2026-09-21T09:00:10.000Z",
      endedAt: "2026-09-21T09:01:30.000Z",
    },
  ]);
  expect(conversation.title).toBe("Summarize the entry point");
  expect(conversation.projectPath).toBe("/home/dev/project");
  expect(conversation.gitBranch).toBe("main");
  expect(conversation.clientVersion).toBe("2.1.278");
  expect(conversation.startedAt).toBe("2026-09-21T09:00:00.000Z");
  expect(conversation.endedAt).toBe("2026-09-21T09:01:40.000Z");
});

test("a streaming group becomes one message and one request billed from its last line", async () => {
  const conversation = await normalized();
  const lastGroupLine = (await claudeRows())[3]?.recordKey ?? "";
  const message = conversation.messages[1];
  expect(message?.messageKey).toBe("msg_0000000000000000000001");
  expect(message?.parts.map((part) => part.type)).toEqual(["thinking", "text", "tool_call"]);
  expect(message?.text).toBe("Read the entry point first.\nReading the entry point.\nRead");
  const requests = conversation.requests.filter(
    (request) => request.requestKey === "msg_0000000000000000000001",
  );
  expect(requests).toEqual([
    {
      requestKey: "msg_0000000000000000000001",
      messageKey: "msg_0000000000000000000001",
      modelRaw: "claude-opus-5",
      requestedAt: "2026-09-21T09:00:03.000Z",
      usage: {
        inputTokens: 4,
        cacheReadTokens: 58204,
        cacheWriteTokens: 1000,
        cacheWrite1hTokens: 512,
        outputTokens: 137,
        reasoningTokens: 72,
      },
      usageBasis: "reported",
      speed: "standard",
      sourceRecordKey: lastGroupLine,
    },
  ]);
});

test("extra iterations bill separately and synthetic error messages bill nothing", async () => {
  const conversation = await normalized();
  expect(
    conversation.requests.map((request) => [
      request.requestKey,
      request.modelRaw,
      request.usage.outputTokens,
    ]),
  ).toEqual([
    ["msg_0000000000000000000001", "claude-opus-5", 137],
    ["msg_0000000000000000000002", "claude-sonnet-5", 90],
    ["msg_0000000000000000000002#0", "claude-opus-5", 25],
    ["msg_0000000000000000000010", "claude-haiku-4-5-20251001", 40],
  ]);
  expect(conversation.requests[2]?.usage).toEqual({
    inputTokens: 10,
    cacheReadTokens: 58000,
    cacheWriteTokens: 100,
    cacheWrite1hTokens: 0,
    outputTokens: 25,
    reasoningTokens: 0,
  });
  expect(conversation.requests[3]?.speed).toBe("fast");
  expect(conversation.messages[7]?.text).toBe("API Error: 429 rate limit");
});

test("subagent records join the parent conversation and link to the spawning tool call", async () => {
  const conversation = await normalized();
  const spawned = conversation.messages[8];
  expect(spawned?.text).toBe("Find the config loader");
  expect(spawned?.parentMessageKey).toBe("msg_0000000000000000000002");
  expect(conversation.messages[9]?.parentMessageKey).toBe(spawned?.messageKey);
});

test("metadata-only records do not form a conversation", () => {
  const payload = JSON.stringify({ type: "cost-state", sessionId: session, totalCostUSD: 1 });
  expect(claudeNormalizer.normalize(session, [row(streamId, 0, payload)])).toBeNull();
});

test("a request whose message names no model is billed as unknown", () => {
  const conversation = normalizedRecord({
    type: "assistant",
    uuid: "00000000-0000-4000-8000-000000000002",
    message: {
      id: "msg_0000000000000000000001",
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
      usage: { input_tokens: 4, output_tokens: 30 },
    },
  });
  expect(conversation.requests.map((request) => request.modelRaw)).toEqual(["unknown"]);
});

test("an image the agent sent without its data still records its size", () => {
  const data = { omitted: "base64", bytes: 3000 };
  const source = { type: "base64", media_type: "image/png", data };
  const { messages } = normalizedRecord({
    type: "user",
    message: { role: "user", content: [{ type: "image", source }] },
  });
  expect(messages.flatMap((message) => message.parts)).toEqual([
    { type: "image", mediaType: "image/png", bytes: 3000 },
  ]);
});

test("image URIs remain visible as standalone messages and beside text in tool results", () => {
  const image = "data:image/png;base64,AQID";
  const part = {
    type: "image",
    mediaType: "image/png",
    bytes: 3,
    sha256: sha256Hex(new Uint8Array([1, 2, 3])),
  } as const;
  const partsOf = (content: Schema.Json) => {
    const payload = omitInlineImages(
      JSON.stringify({ type: "user", sessionId: session, message: { role: "user", content } }),
    );
    return normalize(session, [row(streamId, 0, payload)]).messages[0]?.parts;
  };
  expect(partsOf(image)).toEqual([part]);
  expect(
    partsOf([
      {
        type: "tool_result",
        tool_use_id: "read",
        content: [
          { type: "text", text: "caption" },
          { type: "text", text: image },
        ],
      },
    ]),
  ).toEqual([{ type: "tool_result", toolKey: "read", output: "caption" }, part]);
});

test("a rate limit error becomes a limit hit that names its window", () => {
  const assistant = (uuid: string, second: number, error: string, text: string) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      sessionId: session,
      timestamp: `2026-10-05T12:23:${String(second).padStart(2, "0")}.000Z`,
      message: {
        id: uuid,
        model: "<synthetic>",
        role: "assistant",
        usage: { input_tokens: 0, output_tokens: 0 },
        content: [{ type: "text", text }],
      },
      isApiErrorMessage: true,
      error,
    });
  const rows = jsonlRows(
    streamId,
    [
      assistant(
        "a",
        1,
        "rate_limit",
        "You've hit your session limit · resets 2:40pm (Europe/Berlin)",
      ),
      assistant("b", 2, "rate_limit", "You've hit your weekly limit · resets Nov 9"),
      assistant("c", 3, "server_error", "API Error: 500"),
    ].join("\n"),
  );
  const conversation = claudeNormalizer.normalize(session, rows);
  expect(conversation?.limitHits?.map((hit) => [hit.occurredAt, hit.windowMinutes])).toEqual([
    ["2026-10-05T12:23:01.000Z", 300],
    ["2026-10-05T12:23:02.000Z", 10_080],
  ]);
});

test("a fork shows the history it copied but counts only its own requests and limits", () => {
  const original = "22222222-2222-4222-8222-222222222222";
  const assistant = (id: string, second: number, extra: Record<string, Schema.Json>) =>
    JSON.stringify({
      type: "assistant",
      uuid: id,
      sessionId: session,
      timestamp: `2026-12-01T09:00:0${second}.000Z`,
      message: {
        id,
        model: "claude-opus-5-6",
        role: "assistant",
        content: [{ type: "text", text: id }],
        usage: { input_tokens: 4, output_tokens: 30 },
      },
      ...extra,
    });
  const forkedFrom = { sessionId: original, messageUuid: "copied" };
  const limit = { isApiErrorMessage: true, error: "rate_limit" };
  const rows = jsonlRows(
    streamId,
    [
      assistant("copied", 1, { forkedFrom }),
      assistant("copied-limit", 2, { ...limit, forkedFrom }),
      assistant("copied-by-flag", 3, { requestSessionId: original }),
      assistant("own", 4, {}),
      assistant("own-named", 5, { requestSessionId: session }),
      assistant("own-limit", 6, limit),
    ].join("\n"),
  );
  const conversation = claudeNormalizer.normalize(session, rows);
  expect(conversation?.messages.map((message) => message.messageKey)).toEqual([
    "copied",
    "copied-limit",
    "copied-by-flag",
    "own",
    "own-named",
    "own-limit",
  ]);
  expect(conversation?.requests.map((request) => request.requestKey)).toEqual(["own", "own-named"]);
  expect(conversation?.limitHits?.map((hit) => hit.occurredAt)).toEqual([
    "2026-12-01T09:00:06.000Z",
  ]);
});

test("trimming drops tool output the result block repeats, and nothing else", async () => {
  const output = "line of build output\n".repeat(80);
  const file = "export const kept = true;\n".repeat(80);
  const toolResult = {
    type: "user",
    uuid: "00000000-0000-4000-8000-0000000000aa",
    sessionId: session,
    timestamp: "2026-09-21T12:00:01.000Z",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_trim", content: output }],
    },
    toolUseResult: { stdout: output, stderr: "", interrupted: false, originalFile: file },
  };
  const wireCopy = JSON.stringify({
    type: "api-request-blob",
    sessionId: session,
    hash: "b".repeat(64),
    message: { role: "user", content: [{ type: "text", text: output }] },
  });
  const rows = [
    ...(await claudeRows()),
    ...jsonlRows(
      streamIdOf({
        kind: "jsonl",
        root: configRoot,
        relativePath: `projects/extra/${session}.jsonl`,
      }),
      [JSON.stringify(toolResult), wireCopy].join("\n"),
    ),
  ];
  const trimmed = rows.map(trimWith(claudeNormalizer));
  expect(normalize(session, trimmed)).toEqual(normalize(session, rows));
  const changed = trimmed.filter((row, index) => row.payload !== rows[index]?.payload);
  expect(changed.map((row) => row.payload)).toEqual([
    JSON.stringify({
      ...toolResult,
      toolUseResult: {
        stdout: { omitted: "tool_result", chars: output.length },
        stderr: "",
        interrupted: false,
        originalFile: file,
      },
    }),
  ]);
});

test("a long listing attachment is named in the transcript without its body, and a long queued message is shown", () => {
  const listing = { type: "skill_listing", content: "skill ".repeat(600) };
  const queued = { type: "queued_command", prompt: "subagent report ".repeat(200) };
  const rows = jsonlRows(
    streamId,
    [listing, queued]
      .map((attachment, index) =>
        JSON.stringify({
          type: "attachment",
          uuid: `00000000-0000-4000-8000-0000000000a${index}`,
          sessionId: session,
          timestamp: "2026-09-21T12:00:01.000Z",
          attachment,
        }),
      )
      .join("\n"),
  );
  expect(
    claudeNormalizer.normalize(session, rows)?.messages.flatMap((message) => message.parts),
  ).toEqual([
    {
      type: "opaque",
      kind: "attachment:skill_listing",
      data: { omitted: "attachment", chars: JSON.stringify(listing).length },
    },
    { type: "opaque", kind: "attachment:queued_command", data: queued },
  ]);
});

test("a prompt typed while Claude works is the user's, and one from another agent is not", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "" } };
  const queued = (prompt: Schema.Json, kind?: string, commandMode = "prompt") => ({
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode,
      prompt,
      ...(kind === undefined ? {} : { origin: { kind } }),
    },
  });
  const rows = jsonlRows(
    streamId,
    [
      { type: "user", message: { content: "Fix the lamp" } },
      queued("Check the fuse too"),
      queued([{ type: "text", text: "Like this" }, image], "human"),
      queued("The review is done", "peer"),
      queued("A task ended", undefined, "task-notification"),
    ]
      .map((record, index) =>
        JSON.stringify({
          uuid: `00000000-0000-4000-8000-0000000000b${index}`,
          sessionId: session,
          timestamp: "2026-09-21T12:00:01.000Z",
          ...record,
        }),
      )
      .join("\n"),
  );
  expect(
    claudeNormalizer.normalize(session, rows)?.messages.map(({ role, text }) => [role, text]),
  ).toEqual([
    ["user", "Fix the lamp"],
    ["user", "Check the fuse too"],
    ["user", "Like this"],
    ["system", ""],
    ["system", ""],
  ]);
});

test("Claude state follows explicit overrides even when they name the default directory", () => {
  expect(claudeStateFiles(host({}))).toEqual(["/home/dev/.claude.json"]);
  expect(claudeStateFiles(host({ CLAUDE_CONFIG_DIR: "~/.claude" }))).toEqual([
    "/home/dev/.claude/.claude.json",
  ]);
  expect(claudeStateFiles(host({ CLAUDE_CONFIG_DIRS: "~/.claude:/opt/claude" }))).toEqual([
    "/home/dev/.claude/.claude.json",
    "/opt/claude/.claude.json",
  ]);
});
