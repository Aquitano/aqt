import { expect, test } from "bun:test";

import { type SourceRecordRow, StreamId } from "@aqt/turnstash-core";
import { Option, type Schema } from "effect";

import { codexNormalizer, codexSource } from "../src/codex/index.ts";
import { codexGuardian as guardian, codexRows as rowsOf } from "./samples.ts";
import {
  discover,
  jsonlRows,
  normalizeWith,
  row as recordRow,
  trimWith,
  withFiles,
} from "./support.ts";

const legacy =
  "sessions/2026/09/19/rollout-2026-09-19T08-00-00-00000000-0000-7000-0000-0000000011aa.jsonl";

const normalized = (rows: ReadonlyArray<SourceRecordRow>) => {
  const [first] = rows;
  const key = first && Option.getOrUndefined(codexNormalizer.conversationKeyOf(first.streamId, ""));
  if (key === undefined) throw new Error("no conversation key");
  return normalizeWith(codexNormalizer)(key, rows);
};

const rolloutHead = (payload: string) =>
  `{"timestamp":"2026-09-20T10:58:18.048Z","ordinal":0,"type":"session_meta","payload":${payload}}\n{"timestamp":"2026-09-20T10:58:19.000Z","ordinal":1,"type":"event_msg","payload":{}}\n`;

const rollout = (id: string, directory = "sessions/2026/09/20") =>
  `${directory}/rollout-2026-09-20T10-58-17-00000000-0000-7000-0000-0000000${id}.jsonl`;

test("discovery keeps rollouts with a session_meta head and prefers the live copy of a basename", () => {
  const valid = rolloutHead(`{"id":"00000000-0000-7000-0000-00000000bbbb"}`);
  return withFiles(
    {
      [rollout("0bbbb")]: valid,
      [rollout("0bbbb", "archived_sessions")]: valid,
      [rollout("0cccc", "archived_sessions")]: valid,
      [rollout("0dddd")]: rolloutHead(`"scalar"`),
      [rollout("0eeee")]: `{"git":{},"id":"x","instructions":"pre-wrapper"}\n`,
      [rollout("0ffff", "sessions/2026/09/notaday")]: valid,
      "history.jsonl": valid,
    },
    async (path) => {
      const root = { path, label: "test" };
      expect(await discover(codexSource, root)).toEqual([
        { kind: "jsonl", root, relativePath: rollout("0cccc", "archived_sessions") },
        { kind: "jsonl", root, relativePath: rollout("0bbbb") },
      ]);
    },
  );
});

test("discovery reads compressed rollouts under their uncompressed name, preferring an uncompressed copy", () => {
  const head = '{"type":"session_meta","payload":{}}\n';
  const compressed = Bun.zstdCompressSync(Buffer.from(head));
  return withFiles(
    {
      [`${rollout("0aaaa")}.zst`]: compressed,
      [`${rollout("0bbbb")}.zst`]: compressed,
      [rollout("0bbbb")]: head,
    },
    async (path) => {
      const root = { path, label: "test" };
      expect(await discover(codexSource, root)).toEqual([
        { kind: "jsonl", root, relativePath: rollout("0aaaa"), compression: "zstd" },
        { kind: "jsonl", root, relativePath: rollout("0bbbb") },
      ]);
    },
  );
});

test("the conversation key is the filename uuid, whatever the record holds", () => {
  const key = codexNormalizer.conversationKeyOf(
    StreamId.make(`abc/jsonl/${guardian}`),
    `{"type":"session_meta","payload":{"id":"00000000-0000-7000-0000-00000000aaaa"}}`,
  );
  expect(Option.getOrNull(key)).toBe("00000000-0000-7000-0000-00000000bbbb");
  expect(
    Option.isNone(
      codexNormalizer.conversationKeyOf(StreamId.make("abc/jsonl/history.jsonl"), "{}"),
    ),
  ).toBe(true);
});

test("the first session_meta wins and the replayed parent one only supplies the parent link", async () => {
  const conversation = normalized(await rowsOf(guardian));
  expect(conversation.conversationKey).toBe("00000000-0000-7000-0000-00000000bbbb");
  expect(conversation.parentConversationKey).toBe("00000000-0000-7000-0000-00000000aaaa");
  expect(conversation.projectPath).toBe("/home/user/project");
  expect(conversation.gitBranch).toBe("main");
  expect(conversation.clientVersion).toBe("0.155.0");
  expect(conversation.startedAt).toBe("2026-09-20T10:58:18.048Z");
  expect(conversation.endedAt).toBe("2026-09-20T10:58:30.000Z");
});

test("messages carry roles, reasoning summaries and image metadata, and ignore item_completed", async () => {
  const conversation = normalized(await rowsOf(guardian));
  expect(conversation.messages.map((message) => [message.role, message.messageKey])).toEqual([
    ["user", "msg_00000000-0000-7000-0000-00000000eeee"],
    ["system", "msg_00000000-0000-7000-0000-00000000eeef"],
    ["assistant", "rs_0000000001"],
    ["assistant", "fc_0000000002"],
    ["tool", "fco_0000000004"],
    ["assistant", "ctc_0000000005"],
    ["tool", "ctco_0000000007"],
    ["assistant", "msg_00000000-0000-7000-0000-00000000ffff"],
    ["user", "msg_00000000-0000-7000-0000-000000010000"],
  ]);
  expect(conversation.messages.map((message) => message.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  expect(conversation.messages[2]?.parts).toEqual([
    { type: "thinking", text: "check the suite first" },
  ]);
  expect(conversation.messages[8]?.parts).toEqual([
    { type: "text", text: "here is the screenshot" },
    { type: "image", mediaType: "image/png", bytes: 8 },
  ]);
  expect(conversation.messages[8]?.text).toBe("here is the screenshot");
});

test("tool calls pair with their output and mcp calls keep the namespaced name", async () => {
  const conversation = normalized(await rowsOf(guardian));
  expect(conversation.toolExecutions).toEqual([
    {
      toolKey: "call_0000000003",
      messageKey: "fc_0000000002",
      name: "mcp__cua_repl__js",
      input: { code: "tools.exec_command('bun test')", title: "run tests" },
      output: "2 tests failed",
      status: "ok",
      startedAt: "2026-09-20T10:58:21.000Z",
      endedAt: "2026-09-20T10:58:21.100Z",
    },
    {
      toolKey: "call_0000000006",
      messageKey: "ctc_0000000005",
      name: "exec",
      input: "bun test packages/core",
      output: "ok",
      status: "ok",
      startedAt: "2026-09-20T10:58:21.200Z",
      endedAt: "2026-09-20T10:58:21.300Z",
    },
  ]);
  expect(conversation.messages[4]?.parts).toEqual([
    { type: "tool_result", toolKey: "call_0000000003", output: "2 tests failed", isError: false },
  ]);
});

const at = (second: number) => `2026-09-20T10:59:${String(second).padStart(2, "0")}.000Z`;

type RolloutRecord = readonly [type: string, payload: Schema.JsonObject];
/** A rollout from its records, each a second after the one before. */
const rolloutOf = (...records: ReadonlyArray<RolloutRecord>) =>
  normalized(
    records.map(([type, payload], index) =>
      recordRow(
        StreamId.make(`machine-a/jsonl/${guardian}`),
        index,
        JSON.stringify({ timestamp: at(index), ordinal: index, type, payload }),
      ),
    ),
  );
const called = (name: string, call_id = "call_1", namespace: string | null = null) =>
  [
    "response_item",
    { type: "custom_tool_call", status: "completed", call_id, name, namespace, input: "" },
  ] as const;
const returned = (output: Schema.Json, call_id = "call_1") =>
  ["response_item", { type: "custom_tool_call_output", call_id, output }] as const;

const script = (header: string, text: string) => [
  { type: "input_text", text: `${header}\nWall time 0.4 seconds\nOutput:\n` },
  { type: "input_text", text },
];
const result = (exitCode: number) =>
  `{"chunk_id":"ab12","wall_time_seconds":0.3,"exit_code":${exitCode},"output":"done"}`;
const ended = (exitCode: number, startedAt: number) =>
  [
    "event_msg",
    {
      type: "item_completed",
      started_at_ms: Date.parse(at(startedAt)),
      item: { type: "CommandExecution", id: "exec-1", exit_code: exitCode },
    },
  ] as const;
const printed = "Script completed\nWall time 0.4 seconds\nOutput:\nno exit code here";
const statuses = (...records: ReadonlyArray<RolloutRecord>) =>
  rolloutOf(...records).toolExecutions.map((tool) => tool.status);
const settings = (thread_settings: Schema.JsonObject) =>
  ["event_msg", { type: "thread_settings_applied", thread_settings }] as const;
const usageRecord = (response_id: string) =>
  ["token_usage_record", { response_id, usage: { input_tokens: 100, output_tokens: 10 } }] as const;

test("a call failed when the header Codex writes names a nonzero exit code, whatever the program printed", () => {
  const outputs: ReadonlyArray<readonly [string, Schema.Json, "ok" | "error"]> = [
    ["shell_command", "Exit code: 1\nWall time: 0.4 seconds\nOutput:\n", "error"],
    [
      "shell_command",
      "Exit code: 124\nWall time: 9 seconds\nTotal output lines: 9\nOutput:\n",
      "error",
    ],
    [
      "shell_command",
      "Exit code: 0\nWall time: 0.4 seconds\nOutput:\nExit code: 1\nWall time: 1 seconds",
      "ok",
    ],
    ["shell_command", "error: exited with code 1", "ok"],
    [
      "exec_command",
      "Chunk ID: ab12\nWall time: 0.4 seconds\nProcess exited with code -1\nOutput:\n",
      "error",
    ],
    ["exec_command", "Wall time: 0.4 seconds\nProcess exited with code 2\nOutput:\n", "error"],
    [
      "exec_command",
      "Chunk ID: ab12\nWall time: 0.4 seconds\nProcess exited with code 0\nOutput:\nProcess exited with code 1\n",
      "ok",
    ],
    [
      "exec_command",
      "Chunk ID: ab12\nWall time: 9 seconds\nProcess running with session ID 7\nOutput:\n",
      "ok",
    ],
    [
      "write_stdin",
      "Chunk ID: cd34\nWall time: 1 seconds\nProcess exited with code 1\nOutput:\n",
      "error",
    ],
    [
      "apply_patch",
      `{"output":"no match","metadata":{"exit_code":1,"duration_seconds":0.1}}`,
      "error",
    ],
    [
      "apply_patch",
      `{"output":"{\\"exit_code\\":1}","metadata":{"exit_code":0,"duration_seconds":0.1}}`,
      "ok",
    ],
    ["exec", script("Script failed", "Script error: boom"), "error"],
    ["exec", script("Script completed", result(1)), "error"],
    ["exec", script("Script completed", result(0)), "ok"],
    ["exec", script("Script completed", `found ${result(1)} in a log`), "ok"],
    ["wait", script("Script running with cell ID 4", "still going"), "ok"],
  ];
  for (const [name, output, status] of outputs) {
    const conversation = rolloutOf(called(name), returned(output));
    expect([output, conversation.toolExecutions[0]?.status]).toEqual([output, status]);
    expect(conversation.messages[1]?.parts).toMatchObject([{ isError: status === "error" }]);
  }
});

test("an MCP tool that returns a log starting with a shell header did not fail", () => {
  const conversation = rolloutOf(
    ...[
      "Exit code: 1\nWall time: 0.4 seconds\nOutput:\nbuild log",
      "Chunk ID: ab12\nWall time: 0.4 seconds\nProcess exited with code 1\nOutput:\n",
      `{"output":"build log","metadata":{"exit_code":1}}`,
      script("Script failed", "build log"),
    ].flatMap((output, index) => [
      called("read_log", `call_${index}`, "mcp__builds"),
      returned(output, `call_${index}`),
    ]),
  );
  expect(conversation.toolExecutions.map((tool) => [tool.name, tool.status])).toEqual(
    Array.from({ length: 4 }, () => ["mcp__builds__read_log", "ok"]),
  );
});

const waited = (call_id: string, cell_id: string) =>
  [
    "response_item",
    { type: "function_call", call_id, name: "wait", arguments: JSON.stringify({ cell_id }) },
  ] as const;

test("a command that started before a wait and exited nonzero during it fails the wait", () => {
  const running = "Script running with cell ID 7\nWall time 9 seconds\nOutput:\n";
  const leftOver = [called("exec"), returned(running), waited("call_2", "7")] as const;
  expect(statuses(...leftOver, ended(1, 0), returned(printed, "call_2"))).toEqual(["ok", "error"]);
  // A wait that comes back early leaves the script to the next one.
  expect(
    statuses(
      ...leftOver,
      returned(running, "call_2"),
      waited("call_3", "7"),
      ended(1, 0),
      returned(printed, "call_3"),
    ),
  ).toEqual(["ok", "ok", "error"]);
  expect(
    statuses(
      called("exec"),
      returned(running),
      waited("call_2", "8"),
      ended(1, 0),
      returned(printed, "call_2"),
    ),
  ).toEqual(["ok", "ok"]);
});

test("a script failed when a command it alone can have started exited nonzero", () => {
  expect(statuses(called("exec"), ended(1, 0), returned(printed))).toEqual(["error"]);
  expect(statuses(called("exec"), ended(0, 0), returned(printed))).toEqual(["ok"]);
  // A command left over from an earlier script ends while a later one runs.
  expect(
    statuses(
      called("exec"),
      returned(printed),
      called("exec", "call_2"),
      ended(1, 0),
      returned(printed, "call_2"),
    ),
  ).toEqual(["ok", "ok"]);
  // Either of two scripts running side by side may have started it.
  expect(
    statuses(
      called("exec"),
      called("exec", "call_2"),
      ended(1, 1),
      returned(printed),
      returned(printed, "call_2"),
    ),
  ).toEqual(["ok", "ok"]);
});

test("requests carry the speed of the service tier in force, and a tier without a known speed stays visible", () => {
  const conversation = rolloutOf(
    usageRecord("before"),
    settings({ model: "gpt-6-astra", service_tier: "priority" }),
    usageRecord("priority"),
    settings({ model: "gpt-6-astra", service_tier: "ultrafast" }),
    usageRecord("ultrafast"),
    settings({ model: "gpt-6-astra", service_tier: "default" }),
    usageRecord("default"),
    settings({ model: "gpt-6-astra", service_tier: "flex" }),
    usageRecord("flex"),
    settings({ model: "gpt-6-astra" }),
    usageRecord("omitted"),
  );
  expect(conversation.requests.map(({ requestKey, speed }) => [requestKey, speed])).toEqual([
    ["before", undefined],
    ["priority", "fast"],
    ["ultrafast", "ultrafast"],
    ["default", "standard"],
    ["flex", "unknown"],
    ["omitted", "standard"],
  ]);
});

const settingsOf = (thread_id: string, service_tier: string) =>
  [
    "event_msg",
    { type: "thread_settings_applied", thread_id, thread_settings: { service_tier } },
  ] as const;

test("a parent's settings copied into a fork leave the speed of the fork's requests alone", () => {
  const parent = "00000000-0000-7000-0000-00000000aaaa";
  const own = "00000000-0000-7000-0000-00000000bbbb";
  const conversation = rolloutOf(
    settingsOf(parent, "priority"),
    usageRecord("before"),
    settingsOf(own, "ultrafast"),
    settingsOf(parent, "priority"),
    usageRecord("after"),
  );
  expect(conversation.requests.map((request) => request.speed)).toEqual([undefined, "ultrafast"]);
});

test("a token_usage_record is the request and the token_count that follows it is ignored", async () => {
  const rows = await rowsOf(guardian);
  const conversation = normalized(rows);
  const usageRow = rows.find((row) => row.payload.includes(`"type":"token_usage_record"`));
  if (usageRow === undefined) throw new Error("fixture has no token_usage_record");
  expect(conversation.requests).toEqual([
    {
      requestKey: "resp_0000000008",
      messageKey: "msg_00000000-0000-7000-0000-00000000ffff",
      modelRaw: "gpt-5.6-sol",
      routeHint: "openai",
      requestedAt: "2026-09-20T10:58:21.802Z",
      usage: {
        inputTokens: 12322,
        cacheReadTokens: 4864,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        outputTokens: 93,
        reasoningTokens: 37,
      },
      usageBasis: "reported",
      sourceRecordKey: usageRow.recordKey,
    },
  ]);
});

test("without token_usage_record the three token_count modes and both repeat guards apply", async () => {
  const conversation = normalized(await rowsOf(legacy));
  expect(
    conversation.requests.map((request) => [
      request.requestKey,
      request.usageBasis,
      request.modelRaw,
    ]),
  ).toEqual([
    ["ordinal:4", "reported", "gpt-5.1-codex"],
    ["ordinal:6", "cumulative_delta", "gpt-5.1-codex"],
  ]);
  expect(conversation.requests.map((request) => request.usage)).toEqual([
    {
      inputTokens: 800,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 50,
      reasoningTokens: 10,
    },
    {
      inputTokens: 1000,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      outputTokens: 70,
      reasoningTokens: 30,
    },
  ]);
});

test("a session header without messages, tools or requests normalizes to null", () => {
  const streamId = StreamId.make(`abc/jsonl/${guardian}`);
  const rows = [rolloutHead(`{"id":"x"}`), `{"record_type":"state"}`].map((payload, index) =>
    recordRow(streamId, index, payload),
  );
  expect(codexNormalizer.normalize("00000000-0000-7000-0000-00000000bbbb", rows)).toBeNull();
});

test("rollouts without ordinals preserve usage and deduplicate copies across machines", async () => {
  const original = await rowsOf(legacy);
  const withoutOrdinals = original.map((row) => ({
    ...row,
    payload: row.payload.replace(/"ordinal":\s*\d+,?\s*/g, ""),
  }));
  const single = normalized(withoutOrdinals);
  expect(single.requests.map(({ usage, modelRaw }) => ({ usage, modelRaw }))).toEqual(
    normalized(original).requests.map(({ usage, modelRaw }) => ({ usage, modelRaw })),
  );
  expect(single.messages.length).toBe(normalized(original).messages.length);
  const otherMachine = withoutOrdinals.map((row) => ({
    ...row,
    streamId: StreamId.make(row.streamId.replace("machine-a", "machine-b")),
  }));
  expect(normalized([...otherMachine, ...withoutOrdinals].toReversed())).toEqual(single);
});

test("forks keep their own usage and ignore replayed usage owned by the parent thread", () => {
  const child = "00000000-0000-7000-0000-00000000bbbb";
  const parent = "00000000-0000-7000-0000-00000000aaaa";
  const streamId = StreamId.make(`machine-a/jsonl/${guardian}`);
  const row = (ordinal: number, type: string, payload: Schema.JsonObject) =>
    recordRow(
      streamId,
      ordinal,
      JSON.stringify({ ordinal, timestamp: "2026-09-20T10:58:30.000Z", type, payload }),
    );
  const header = row(0, "session_meta", {
    id: child,
    session_id: parent,
    parent_thread_id: parent,
  });
  const usage = { input_tokens: 100, output_tokens: 10 };
  const inherited = row(1, "token_usage_record", {
    thread_id: parent,
    response_id: "parent-response",
    usage,
  });
  const own = row(2, "token_usage_record", {
    thread_id: child,
    response_id: "child-response",
    usage,
  });
  expect(
    normalized([header, inherited, own]).requests.map((request) => request.requestKey),
  ).toEqual(["child-response"]);
  const tokenCount = row(3, "event_msg", {
    type: "token_count",
    info: { last_token_usage: usage },
  });
  const withLegacy = normalized([
    header,
    inherited,
    { ...tokenCount, payload: tokenCount.payload.replace("10:58:30", "10:58:40") },
  ]);
  expect(withLegacy.requests.map((request) => request.requestKey)).toEqual(["ordinal:3"]);
});

const codexEvent = (ordinal: number, payload: Schema.JsonObject) =>
  JSON.stringify({ timestamp: "2026-09-20T10:58:31.000Z", ordinal, type: "event_msg", payload });

test("trimming drops encrypted reasoning and events that repeat a response item, and keeps every other event", async () => {
  const repeated = codexEvent(17, { type: "agent_message", message: "Tests pass.", phase: null });
  const rows = [
    ...(await rowsOf(guardian)),
    ...[
      repeated,
      codexEvent(18, { type: "thread_rolled_back", num_turns: 1 }),
      codexEvent(19, { type: "added_by_a_later_codex", detail: { kept: true } }),
    ].map((payload, index) =>
      recordRow(StreamId.make(`machine-a/jsonl/${guardian}`), 1_000_000 + index, payload),
    ),
  ];
  const trimmed = rows.map(trimWith(codexNormalizer));
  expect(normalized(trimmed)).toEqual(normalized(rows));
  const kept = trimmed.map((row) => row.payload);
  expect(kept.join("\n")).not.toContain("encrypted_content");
  expect(kept).toContain(codexEvent(17, { type: "agent_message" }));
  const otherEvents = rows.filter(
    ({ payload }) => payload.includes('"event_msg"') && payload !== repeated,
  );
  for (const row of otherEvents) expect(kept).toContain(row.payload);
});

test("rate limits preserve the endpoints of unchanged readings, with reset jitter ignored", () => {
  const stream = StreamId.make(
    "machine-a/jsonl/sessions/2026/09/20/rollout-2026-09-20T10-58-17-00000000-0000-7000-0000-00000000eeee.jsonl",
  );
  const tokenCount = (second: number, usedPercent: number, resetsAt: number, secondary?: number) =>
    JSON.stringify({
      timestamp: `2026-09-20T10:58:${String(second).padStart(2, "0")}.000Z`,
      ordinal: second,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: null,
        rate_limits: {
          limit_id: "codex",
          plan_type: "prolite",
          primary: { used_percent: usedPercent, window_minutes: 10_080, resets_at: resetsAt },
          secondary:
            secondary === undefined
              ? null
              : { used_percent: secondary, window_minutes: 300, resets_at: resetsAt },
        },
      },
    });
  const other = JSON.stringify({
    timestamp: "2026-09-20T10:58:40.000Z",
    ordinal: 40,
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        limit_id: "codex_other",
        primary: { used_percent: 99, window_minutes: 10_080, resets_at: 1_790_500_000 },
      },
    },
  });
  const head = rolloutHead(
    `{"id":"00000000-0000-7000-0000-00000000eeee","creator_account_id":"workspace-1","creator_user_id":"user-1"}`,
  );
  const message = JSON.stringify({
    timestamp: "2026-09-20T10:58:19.500Z",
    ordinal: 2,
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
  });
  const rows = jsonlRows(
    stream,
    `${head}${message}
${tokenCount(20, 10, 1_790_500_000, 50)}
${tokenCount(21, 10, 1_790_500_004, 50)}
${tokenCount(22, 11, 1_790_500_002, 50)}
${tokenCount(23, 11, 1_790_500_002, 50)}
${tokenCount(24, 11, 1_790_500_002, 50)}
${other}
`,
  );
  const samples = normalized(rows).limitSamples ?? [];
  expect(new Set(samples.map(({ account }) => account))).toEqual(new Set(["8fc86003dc05f5fb"]));
  expect(
    samples.map((sample) => [
      sample.windowMinutes,
      sample.usedPercent,
      sample.observedAt,
      sample.plan,
    ]),
  ).toEqual([
    [10_080, 10, "2026-09-20T10:58:20.000Z", "prolite"],
    [300, 50, "2026-09-20T10:58:20.000Z", "prolite"],
    [10_080, 10, "2026-09-20T10:58:21.000Z", "prolite"],
    [300, 50, "2026-09-20T10:58:24.000Z", "prolite"],
    [10_080, 11, "2026-09-20T10:58:22.000Z", "prolite"],
    [10_080, 11, "2026-09-20T10:58:24.000Z", "prolite"],
  ]);
});
