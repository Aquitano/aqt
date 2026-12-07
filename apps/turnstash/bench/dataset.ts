import { appendFile, mkdir, rm, stat, truncate } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { Schema } from "effect";

const Provider = Schema.Literals(["claude", "codex"]);
export type Provider = typeof Provider.Type;

const DatasetScale = Schema.Struct({
  /** JSONL bytes to write in total, giants included. */
  totalBytes: Schema.Number,
  giants: Schema.Number,
  giantBytes: Schema.Number,
  days: Schema.Number,
  seed: Schema.Number,
});
export type DatasetScale = typeof DatasetScale.Type;

export const windowNames = ["30m", "today", "7d", "30d", "all"] as const;
export type WindowName = (typeof windowNames)[number];

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;

const windowStarts: { readonly [Name in WindowName]: (anchorMs: number) => number | null } = {
  "30m": (anchorMs) => anchorMs - 30 * minuteMs,
  today: (anchorMs) => Math.floor(anchorMs / dayMs) * dayMs,
  "7d": (anchorMs) => anchorMs - 7 * dayMs,
  "30d": (anchorMs) => anchorMs - 30 * dayMs,
  all: () => null,
};

/** Start of a read window that ends at the dataset anchor; null reads all time. */
export const windowStart = (name: WindowName, anchorMs: number): Date | null => {
  const start = windowStarts[name](anchorMs);
  return start === null ? null : new Date(start);
};

const Tally = Schema.Struct({
  bytes: Schema.Number,
  records: Schema.Number,
  conversations: Schema.Number,
  requests: Schema.Number,
});
type Tally = typeof Tally.Type;

const ConversationEntry = Schema.Struct({
  provider: Provider,
  sessionId: Schema.String,
  /** Relative to the fake home directory. */
  path: Schema.String,
  cwd: Schema.String,
  bytes: Schema.Number,
  records: Schema.Number,
  requests: Schema.Number,
  startedAt: Schema.String,
  endedAt: Schema.String,
});
type ConversationEntry = typeof ConversationEntry.Type;

const Manifest = Schema.Struct({
  anchor: Schema.String,
  scale: DatasetScale,
  totals: Tally,
  byProvider: Schema.Struct({ claude: Tally, codex: Tally }),
  /** Priced requests whose timestamp falls inside each window, counted while writing. */
  windowRequests: Schema.Struct({
    "30m": Schema.Number,
    today: Schema.Number,
    "7d": Schema.Number,
    "30d": Schema.Number,
    all: Schema.Number,
  }),
  conversations: Schema.Array(ConversationEntry),
});
export type Manifest = typeof Manifest.Type;

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest));

export const homeOf = (root: string) => join(root, "home");
export const manifestPath = (root: string) => join(root, "manifest.json");

const mulberry32 = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

type Random = ReturnType<typeof mulberry32>;

const int = (random: Random, min: number, max: number) =>
  min + Math.floor(random() * (max - min + 1));
const pick = <T>(random: Random, items: ReadonlyArray<T>): T => {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) throw new Error("pick from an empty list");
  return item;
};
const gaussian = (random: Random) =>
  Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
const logNormal = (random: Random, median: number, sigma: number) =>
  median * Math.exp(sigma * gaussian(random));
const exponential = (random: Random) => -Math.log(1 - random());
const hex = (random: Random, length: number) => {
  let out = "";
  while (out.length < length)
    out += Math.floor(random() * 0x1_0000_0000)
      .toString(16)
      .padStart(8, "0");
  return out.slice(0, length);
};
const uuid = (random: Random) => {
  const h = hex(random, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20)}`;
};
const iso = (ms: number) => new Date(ms).toISOString();

const words =
  "the a to of and in is it for on that with this as be by from at or an are not we you can if will when then this test build server agent query index record batch stream token model request cost price window limit cache read write file path line column table schema migrate normalize ingest valuation catalog conversation message tool output input error retry timeout memory buffer worker queue drain sync commit branch review deploy config value result status count total sum join filter group order limit offset parse decode encode hash redact payload json text array object string number boolean null undefined async await promise effect layer service context scope fiber stream chunk sink source provider claude codex session turn prompt assistant user system thinking reasoning function call shell command exit code stdout stderr diff patch hunk lint format typecheck vitest bun node postgres paradedb bm25 search rank score explain analyze buffers shared hit read planning execution rows loops width startup actual".split(
    " ",
  );
const identifiers = [
  "loadRecords",
  "normalizeDirty",
  "valuePending",
  "applyBatch",
  "computeStats",
  "limitDrain",
  "pricedRequests",
  "markDirty",
  "openJsonl",
  "commitScan",
  "requestConditions",
  "activeValuation",
  "conversationSummaries",
  "toolExecutions",
  "sourceRecords",
];

// One shared text pool keeps generation fast; every field slices a different window of it.
const corpusOf = (random: Random, size: number) => {
  const parts: Array<string> = [];
  let length = 0;
  while (length < size) {
    const roll = random();
    let line: string;
    if (roll < 0.45) {
      const count = int(random, 6, 22);
      const sentence: Array<string> = [];
      for (let i = 0; i < count; i++) sentence.push(pick(random, words));
      line = `${sentence.join(" ")}.`;
    } else if (roll < 0.8) {
      line = `  const ${pick(random, words)}${int(random, 0, 99)} = await ${pick(random, identifiers)}(${pick(random, words)}, ${int(random, 0, 5000)});`;
    } else if (roll < 0.92) {
      line = `src/${pick(random, words)}/${pick(random, identifiers)}.ts:${int(random, 1, 900)}:${int(random, 1, 80)}  ${pick(random, words)} ${pick(random, words)} ${pick(random, words)}`;
    } else {
      line = `(pass) ${pick(random, identifiers)} > ${pick(random, words)} ${pick(random, words)} [${int(random, 0, 900)}.${int(random, 10, 99)}ms]`;
    }
    parts.push(line);
    length += line.length + 1;
  }
  return parts.join("\n");
};

class TextPool {
  constructor(
    private readonly corpus: string,
    private readonly random: Random,
  ) {}

  text(length: number) {
    const size = Math.max(1, Math.min(Math.round(length), this.corpus.length - 1));
    const start = Math.floor(this.random() * (this.corpus.length - size));
    return this.corpus.slice(start, start + size);
  }
}

const projects = [
  "aqt",
  "turnstash",
  "notch",
  "bank",
  "gallery",
  "tracker",
  "img",
  "homelab",
  "dotfiles",
  "starboard",
  "ledger",
  "atlas",
  "relay",
  "orbit",
  "quill",
  "harbor",
  "fable",
  "kiln",
  "lumen",
  "pylon",
];
// The paths do not exist on the bench host, so the agent's commit linking has nothing to walk.
const cwdOf = (project: string) => `/home/bench/code/${project}`;
const slugOf = (cwd: string) => cwd.replaceAll("/", "-");

interface Counter {
  readonly windowStarts: ReadonlyArray<readonly [WindowName, number]>;
  readonly windowRequests: { [Name in WindowName]: number };
}

const counterOf = (anchorMs: number): Counter => ({
  windowStarts: windowNames.map(
    (name) => [name, windowStart(name, anchorMs)?.getTime() ?? Number.NEGATIVE_INFINITY] as const,
  ),
  windowRequests: { "30m": 0, today: 0, "7d": 0, "30d": 0, all: 0 },
});

interface Sink {
  write(text: string): void;
  end(): Promise<void>;
}

const fileSink = (path: string): Sink => {
  const writer = Bun.file(path).writer({ highWaterMark: 1 << 20 });
  const flushes: Array<Promise<number>> = [];
  return {
    write: (text) => {
      const written = writer.write(text);
      if (written instanceof Promise) flushes.push(written);
    },
    end: async () => {
      await Promise.all(flushes);
      await writer.end();
    },
  };
};

// Appends are a few hundred lines, so they collect in memory and land with one append call.
const appendSink = (path: string): Sink => {
  const chunks: Array<string> = [];
  return {
    write: (text) => {
      chunks.push(text);
    },
    end: () => appendFile(path, chunks.join("")),
  };
};

class Transcript {
  bytes = 0;
  records = 0;
  requests = 0;

  constructor(
    private readonly sink: Sink,
    private readonly counter: Counter,
  ) {}

  line(value: Schema.JsonObject) {
    const text = `${JSON.stringify(value)}\n`;
    this.sink.write(text);
    this.bytes += Buffer.byteLength(text);
    this.records += 1;
  }

  request(atMs: number) {
    this.requests += 1;
    for (const [name, start] of this.counter.windowStarts)
      if (atMs >= start) this.counter.windowRequests[name] += 1;
  }

  async close() {
    await this.sink.end();
  }
}

// Spreads records so the last one lands near the planned end, whatever sizes the records turn out to have.
class Timeline {
  private now: number;

  constructor(
    startMs: number,
    private readonly endMs: number,
    private readonly plannedBytes: number,
    private readonly random: Random,
  ) {
    this.now = startMs;
  }

  next(transcript: Transcript, stretch = 1) {
    const averageBytes = transcript.records === 0 ? 2500 : transcript.bytes / transcript.records;
    const remaining = Math.max(1, (this.plannedBytes - transcript.bytes) / averageBytes);
    const mean = Math.max(1, (this.endMs - this.now) / remaining);
    this.now = Math.min(
      this.endMs,
      this.now + Math.max(1, mean * stretch * exponential(this.random)),
    );
    return this.now;
  }
}

interface Plan {
  readonly provider: Provider;
  readonly bytes: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly project: string;
}

interface Writer {
  readonly random: Random;
  readonly pool: TextPool;
}

const toolOutputLength = (random: Random) => Math.min(120_000, logNormal(random, 1_600, 1.5));

const claudeModels = [
  "claude-opus-4-6",
  "claude-opus-4-6",
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
];
interface ClaudeTool {
  readonly name: string;
  readonly input: (target: string, pool: TextPool) => Schema.JsonObject;
  readonly result: (target: string, output: string) => Schema.JsonObject;
}

const fileResult = (target: string): Schema.JsonObject => ({
  type: "text",
  file: { filePath: target, numLines: 1, startLine: 1, totalLines: 1 },
});
const pathInput = (target: string): Schema.JsonObject => ({ file_path: target });

// Bash and Read results keep a second copy of the output in toolUseResult, as Claude Code writes them.
const claudeTools: ReadonlyArray<ClaudeTool> = [
  {
    name: "Bash",
    input: (target, pool) => ({ command: `bun test ${target}`, description: pool.text(40) }),
    result: (_target, output) => ({
      stdout: output,
      stderr: "",
      interrupted: false,
      isImage: false,
    }),
  },
  {
    name: "Read",
    input: pathInput,
    result: (target, output) => ({
      type: "text",
      file: { filePath: target, content: output, numLines: 40, startLine: 1, totalLines: 40 },
    }),
  },
  {
    name: "Edit",
    input: (target, pool) => ({
      file_path: target,
      old_string: pool.text(200),
      new_string: pool.text(240),
    }),
    result: fileResult,
  },
  { name: "Grep", input: pathInput, result: fileResult },
  { name: "Glob", input: pathInput, result: fileResult },
  { name: "Write", input: pathInput, result: fileResult },
];

const claudeUsage = (random: Random, context: number) => {
  const input = int(random, 1, 40);
  const cacheWrite = int(random, 0, 6_000);
  const oneHour = Math.floor(cacheWrite * random() * 0.5);
  const output = Math.round(logNormal(random, 280, 1));
  const thinking = Math.floor(output * random() * 0.6);
  const cacheCreation = {
    ephemeral_1h_input_tokens: oneHour,
    ephemeral_5m_input_tokens: cacheWrite - oneHour,
  };
  return {
    input_tokens: input,
    cache_creation_input_tokens: cacheWrite,
    cache_read_input_tokens: context,
    output_tokens: output,
    output_tokens_details: { thinking_tokens: thinking },
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: "standard",
    cache_creation: cacheCreation,
    inference_geo: "not_available",
    iterations: [
      {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: context,
        cache_creation_input_tokens: cacheWrite,
        cache_creation: cacheCreation,
        type: "message",
      },
    ],
    speed: "standard",
  };
};

interface ClaudeSession {
  readonly sessionId: string;
  readonly cwd: string;
  parentUuid: string | null;
  context: number;
}

// One user turn: a prompt, a few assistant messages that each call a tool, and a closing answer.
const claudeTurn = (
  writer: Writer,
  transcript: Transcript,
  session: ClaudeSession,
  clock: () => number,
) => {
  const { random, pool } = writer;
  const base = {
    userType: "external",
    entrypoint: "cli",
    cwd: session.cwd,
    sessionId: session.sessionId,
    version: "2.1.278",
    gitBranch: "main",
    slug: slugOf(session.cwd),
  };
  const promptId = `prompt_${hex(random, 16)}`;
  const promptUuid = uuid(random);
  transcript.line({
    parentUuid: session.parentUuid,
    isSidechain: false,
    promptId,
    type: "user",
    message: { role: "user", content: pool.text(logNormal(random, 220, 1)) },
    uuid: promptUuid,
    timestamp: iso(clock()),
    permissionMode: "auto",
    origin: { kind: "human" },
    promptSource: "typed",
    ...base,
  });
  session.parentUuid = promptUuid;
  const steps = 1 + Math.floor(exponential(random) * 5);
  const model = pick(random, claudeModels);
  for (let step = 0; step < steps; step++) {
    const final = step === steps - 1;
    const messageId = `msg_${hex(random, 24)}`;
    const requestId = `req_${hex(random, 24)}`;
    session.context = Math.min(900_000, session.context + int(random, 500, 6_000));
    const usage = claudeUsage(random, session.context);
    const blocks: Array<Schema.JsonObject> = [];
    if (random() < 0.5)
      blocks.push({
        type: "thinking",
        thinking: pool.text(logNormal(random, 500, 0.9)),
        signature: hex(random, 64),
      });
    if (final || random() < 0.4)
      blocks.push({ type: "text", text: pool.text(logNormal(random, 400, 1)) });
    const tool = pick(random, claudeTools);
    const toolUseId = `toolu_${hex(random, 24)}`;
    const target = `${session.cwd}/src/${pick(random, words)}/${pick(random, identifiers)}.ts`;
    if (!final)
      blocks.push({
        type: "tool_use",
        id: toolUseId,
        name: tool.name,
        input: tool.input(target, pool),
        caller: { type: "direct" },
      });
    for (const [index, block] of blocks.entries()) {
      const at = clock();
      if (index === 0) transcript.request(at);
      const recordUuid = uuid(random);
      transcript.line({
        parentUuid: session.parentUuid,
        isSidechain: false,
        message: {
          model,
          id: messageId,
          type: "message",
          role: "assistant",
          content: [block],
          stop_reason: final ? "end_turn" : index === blocks.length - 1 ? "tool_use" : null,
          stop_sequence: null,
          stop_details: null,
          usage,
          diagnostics: [],
        },
        requestId,
        type: "assistant",
        uuid: recordUuid,
        timestamp: iso(at),
        apiBlockIndex: index,
        effort: "high",
        ...base,
      });
      session.parentUuid = recordUuid;
    }
    if (final) break;
    const output = pool.text(toolOutputLength(random));
    const resultUuid = uuid(random);
    transcript.line({
      parentUuid: session.parentUuid,
      isSidechain: false,
      promptId,
      type: "user",
      message: {
        role: "user",
        content: [
          { tool_use_id: toolUseId, type: "tool_result", content: output, is_error: false },
        ],
      },
      uuid: resultUuid,
      timestamp: iso(clock()),
      toolUseResult: tool.result(target, output),
      sourceToolAssistantUUID: session.parentUuid,
      ...base,
    });
    session.parentUuid = resultUuid;
  }
  const doneUuid = uuid(random);
  transcript.line({
    parentUuid: session.parentUuid,
    isSidechain: false,
    type: "system",
    subtype: "turn_duration",
    durationMs: int(random, 4_000, 600_000),
    messageCount: steps * 3,
    uuid: doneUuid,
    timestamp: iso(clock()),
    ...base,
  });
  session.parentUuid = doneUuid;
};

const codexModels = ["gpt-5.3-codex", "gpt-5.3-codex", "gpt-5.3-codex", "gpt-5.5"];

// Codex reports plan usage on every token count; deriving it from the time keeps every rollout consistent.
const rateWindow = (atMs: number, windowMinutes: number) => {
  const length = windowMinutes * minuteMs;
  const index = Math.floor(atMs / length);
  const peak = 25 + (((index * 2_654_435_761) >>> 0) % 75);
  return {
    used_percent: Math.round((peak * (atMs - index * length)) / length),
    window_minutes: windowMinutes,
    resets_at: Math.floor(((index + 1) * length) / 1000),
  };
};

interface CodexUsage {
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly cache_write_input_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_output_tokens: number;
  readonly total_tokens: number;
}

const addUsage = (a: CodexUsage, b: CodexUsage): CodexUsage => ({
  input_tokens: a.input_tokens + b.input_tokens,
  cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
  cache_write_input_tokens: a.cache_write_input_tokens + b.cache_write_input_tokens,
  output_tokens: a.output_tokens + b.output_tokens,
  reasoning_output_tokens: a.reasoning_output_tokens + b.reasoning_output_tokens,
  total_tokens: a.total_tokens + b.total_tokens,
});

const usageFrom = (input: number, output: number): CodexUsage => ({
  input_tokens: input,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: 0,
  total_tokens: input + output,
});

interface CodexSession {
  readonly sessionId: string;
  readonly cwd: string;
  ordinal: number;
  totals: CodexUsage;
}

interface CodexEntry {
  readonly type: string;
  readonly payload: Schema.JsonObject;
}

const codexLine = (
  transcript: Transcript,
  session: CodexSession,
  at: number,
  entry: CodexEntry,
) => {
  transcript.line({
    timestamp: iso(at),
    ordinal: session.ordinal,
    type: entry.type,
    payload: entry.payload,
  });
  session.ordinal += 1;
};

const tokenCount = (writer: Writer, transcript: Transcript, session: CodexSession, at: number) => {
  const { random } = writer;
  const cached = int(random, 2_000, 120_000);
  const input = cached + int(random, 200, 9_000);
  const output = Math.round(logNormal(random, 300, 1));
  const last: CodexUsage = {
    ...usageFrom(input, output),
    cached_input_tokens: cached,
    reasoning_output_tokens: int(random, 0, 400),
  };
  session.totals = addUsage(session.totals, last);
  transcript.request(at);
  codexLine(transcript, session, at, {
    type: "event_msg",
    payload: {
      type: "token_count",
      info: {
        total_token_usage: { ...session.totals },
        last_token_usage: { ...last },
        model_context_window: 258_400,
      },
      rate_limits: {
        limit_id: "codex",
        primary: rateWindow(at, 300),
        secondary: rateWindow(at, 10_080),
        plan_type: "pro",
      },
    },
  });
};

const codexTurn = (
  writer: Writer,
  transcript: Transcript,
  session: CodexSession,
  clock: () => number,
) => {
  const { random, pool } = writer;
  const turnId = uuid(random);
  const startedAt = clock();
  codexLine(transcript, session, startedAt, {
    type: "turn_context",
    payload: {
      turn_id: turnId,
      cwd: session.cwd,
      current_date: iso(startedAt).slice(0, 10),
      timezone: "UTC",
      approval_policy: "never",
      sandbox_policy: { type: "workspace-write" },
      model: pick(random, codexModels),
      effort: "high",
      summary: "auto",
    },
  });
  const prompt = pool.text(logNormal(random, 220, 1));
  codexLine(transcript, session, clock(), {
    type: "response_item",
    payload: {
      type: "message",
      id: `msg_${uuid(random)}`,
      role: "user",
      content: [{ type: "input_text", text: prompt }],
    },
  });
  codexLine(transcript, session, clock(), {
    type: "event_msg",
    payload: { type: "user_message", message: prompt, images: [] },
  });
  const steps = 1 + Math.floor(exponential(random) * 5);
  for (let step = 0; step < steps; step++) {
    const summary = pool.text(logNormal(random, 300, 0.8));
    codexLine(transcript, session, clock(), {
      type: "response_item",
      payload: {
        type: "reasoning",
        id: `rs_${hex(random, 24)}`,
        summary: [{ type: "summary_text", text: summary }],
        content: null,
        encrypted_content: Buffer.from(pool.text(int(random, 800, 2_400))).toString("base64"),
      },
    });
    codexLine(transcript, session, clock(), {
      type: "event_msg",
      payload: { type: "agent_reasoning", text: summary },
    });
    const callId = `call_${hex(random, 24)}`;
    codexLine(transcript, session, clock(), {
      type: "response_item",
      payload: {
        type: "function_call",
        id: `fc_${hex(random, 24)}`,
        name: "exec_command",
        arguments: JSON.stringify({
          cmd: `rg -n ${pick(random, identifiers)} src/${pick(random, words)}`,
          workdir: session.cwd,
        }),
        call_id: callId,
      },
    });
    tokenCount(writer, transcript, session, clock());
    codexLine(transcript, session, clock(), {
      type: "response_item",
      payload: {
        type: "function_call_output",
        call_id: callId,
        output: pool.text(toolOutputLength(random)),
      },
    });
  }
  const answer = pool.text(logNormal(random, 400, 1));
  codexLine(transcript, session, clock(), {
    type: "response_item",
    payload: {
      type: "message",
      id: `msg_${uuid(random)}`,
      role: "assistant",
      content: [{ type: "output_text", text: answer }],
    },
  });
  codexLine(transcript, session, clock(), {
    type: "event_msg",
    payload: { type: "agent_message", message: answer },
  });
  tokenCount(writer, transcript, session, clock());
  codexLine(transcript, session, clock(), {
    type: "event_msg",
    payload: { type: "task_complete", turn_id: turnId },
  });
};

const codexPathOf = (startMs: number, sessionId: string) => {
  const stamp = iso(startMs).slice(0, 19).replaceAll(":", "-");
  const [year, month, day] = stamp.slice(0, 10).split("-");
  return join(
    ".codex",
    "sessions",
    `${year}`,
    `${month}`,
    `${day}`,
    `rollout-${stamp}-${sessionId}.jsonl`,
  );
};

const writeConversation = async (
  writer: Writer,
  home: string,
  plan: Plan,
  counter: Counter,
): Promise<ConversationEntry> => {
  const { random, pool } = writer;
  const sessionId = uuid(random);
  const cwd = cwdOf(plan.project);
  const path =
    plan.provider === "claude"
      ? join(".claude", "projects", slugOf(cwd), `${sessionId}.jsonl`)
      : codexPathOf(plan.startMs, sessionId);
  await mkdir(dirname(join(home, path)), { recursive: true });
  const transcript = new Transcript(fileSink(join(home, path)), counter);
  const timeline = new Timeline(plan.startMs, plan.endMs, plan.bytes, random);
  const clock = () => timeline.next(transcript);
  let first = Number.POSITIVE_INFINITY;
  let last = 0;
  const tracked = () => {
    const at = clock();
    first = Math.min(first, at);
    last = Math.max(last, at);
    return at;
  };
  if (plan.provider === "claude") {
    const session: ClaudeSession = { sessionId, cwd, parentUuid: null, context: 12_000 };
    do claudeTurn(writer, transcript, session, tracked);
    while (transcript.bytes < plan.bytes);
  } else {
    const session: CodexSession = {
      sessionId,
      cwd,
      ordinal: 0,
      totals: usageFrom(0, 0),
    };
    const at = tracked();
    codexLine(transcript, session, at, {
      type: "session_meta",
      payload: {
        session_id: sessionId,
        id: sessionId,
        timestamp: iso(at),
        cwd,
        originator: "codex_cli_rs",
        cli_version: "0.155.0",
        source: "cli",
        thread_source: "user",
        model_provider: "openai",
        base_instructions: { text: pool.text(12_000) },
        history_mode: "paginated",
        git: {
          commit_hash: hex(random, 40),
          branch: "main",
          repository_url: `https://example.invalid/${plan.project}.git`,
        },
      },
    });
    // The session header alone can exceed a small budget, and a rollout without a turn is no conversation.
    do codexTurn(writer, transcript, session, tracked);
    while (transcript.bytes < plan.bytes);
  }
  await transcript.close();
  return {
    provider: plan.provider,
    sessionId,
    path,
    cwd,
    bytes: transcript.bytes,
    records: transcript.records,
    requests: transcript.requests,
    startedAt: iso(first),
    endedAt: iso(last),
  };
};

const planConversations = (random: Random, scale: DatasetScale, anchorMs: number) => {
  const plans: Array<Plan> = [];
  for (let index = 0; index < scale.giants; index++) {
    const endMs = anchorMs - (3 + index * 9) * minuteMs;
    plans.push({
      provider: index % 2 === 0 ? "claude" : "codex",
      bytes: scale.giantBytes * (1 + index * 0.15),
      startMs: endMs - 9 * dayMs,
      endMs,
      project: projects[index % projects.length] ?? "aqt",
    });
  }
  const budget = { claude: scale.totalBytes * 0.6, codex: scale.totalBytes * 0.4 };
  for (const plan of plans) budget[plan.provider] -= plan.bytes;
  let recent = 0;
  while (budget.claude + budget.codex > 0) {
    const provider: Provider =
      budget.codex <= 0 || (budget.claude > 0 && random() < 0.6) ? "claude" : "codex";
    const bytes = Math.max(
      4_000,
      Math.min(60_000_000, budget[provider], logNormal(random, 250_000, 1.5)),
    );
    // A handful of sessions end within the last hour, the rest thin out toward the start of the range.
    const age = recent < 8 ? int(random, 1, 55) * minuteMs : scale.days * dayMs * random() ** 1.6;
    recent += 1;
    const endMs = anchorMs - age;
    const span = Math.min(3 * dayMs, (bytes / 2_600) * 25_000);
    plans.push({
      provider,
      bytes,
      startMs: endMs - span,
      endMs,
      project: pick(random, projects),
    });
    budget[provider] -= bytes;
  }
  return plans;
};

const sumOf = (
  entries: ReadonlyArray<ConversationEntry>,
  field: "bytes" | "records" | "requests",
) => entries.reduce((total, entry) => total + entry[field], 0);

const tallyOf = (entries: ReadonlyArray<ConversationEntry>): Tally => ({
  bytes: sumOf(entries, "bytes"),
  records: sumOf(entries, "records"),
  conversations: entries.length,
  requests: sumOf(entries, "requests"),
});

/** Writes a fresh transcript tree under `<root>/home` and its manifest; returns the manifest. */
export const generate = async (
  root: string,
  scale: DatasetScale,
  anchorMs: number,
  onProgress: (written: number) => void = () => {},
): Promise<Manifest> => {
  const home = homeOf(root);
  await rm(home, { recursive: true, force: true });
  await mkdir(home, { recursive: true });
  const random = mulberry32(scale.seed);
  const writer: Writer = { random, pool: new TextPool(corpusOf(random, 6_000_000), random) };
  const counter = counterOf(anchorMs);
  const conversations: Array<ConversationEntry> = [];
  let written = 0;
  for (const plan of planConversations(random, scale, anchorMs)) {
    const entry = await writeConversation(writer, home, plan, counter);
    conversations.push(entry);
    written += entry.bytes;
    onProgress(written);
  }
  await Bun.write(
    // The runner sets CLAUDE_CONFIG_DIR, and Claude Code then keeps its state file inside that directory.
    join(home, ".claude", ".claude.json"),
    JSON.stringify({
      cachedUsageUtilization: {
        fetchedAtMs: anchorMs,
        utilization: {
          five_hour: { utilization: 42, resets_at: iso(anchorMs + 2 * hourMs) },
          seven_day: { utilization: 61, resets_at: iso(anchorMs + 3 * dayMs) },
        },
      },
      oauthAccount: { organizationRateLimitTier: "default_claude_max_20x" },
    }),
  );
  const ofProvider = (provider: Provider) =>
    tallyOf(conversations.filter((entry) => entry.provider === provider));
  const manifest: Manifest = {
    anchor: iso(anchorMs),
    scale,
    totals: tallyOf(conversations),
    byProvider: { claude: ofProvider("claude"), codex: ofProvider("codex") },
    windowRequests: counter.windowRequests,
    conversations,
  };
  await Bun.write(manifestPath(root), JSON.stringify(manifest, null, 2));
  return manifest;
};

export interface AppendResult {
  readonly startedAt: string;
  readonly lines: number;
  readonly requests: number;
  readonly bytes: number;
  readonly targets: ReadonlyArray<{ readonly path: string; readonly lines: number }>;
}

/**
 * Appends current activity, about 200 lines, to the largest Claude conversation and four short recent ones,
 * the way a running session grows between two syncs.
 */
export const appendRecent = async (
  root: string,
  manifest: Manifest,
  salt: number,
): Promise<AppendResult> => {
  const home = homeOf(root);
  const random = mulberry32(manifest.scale.seed * 7_919 + salt);
  const writer: Writer = { random, pool: new TextPool(corpusOf(random, 400_000), random) };
  const largest = manifest.conversations
    .filter((entry) => entry.provider === "claude")
    .toSorted((a, b) => b.bytes - a.bytes)[0];
  if (largest === undefined) throw new Error("the dataset has no Claude conversation");
  const anchorMs = Date.parse(manifest.anchor);
  const recentShort = (provider: Provider) =>
    manifest.conversations
      .filter(
        (entry) =>
          entry.provider === provider &&
          entry.bytes < 2_000_000 &&
          Date.parse(entry.endedAt) > anchorMs - dayMs,
      )
      .slice(0, 2);
  const targets = [
    { entry: largest, lines: 150 },
    ...[...recentShort("claude"), ...recentShort("codex")].map((entry) => ({ entry, lines: 12 })),
  ];
  const startedMs = Date.now();
  let now = startedMs;
  const clock = () => (now += 20);
  const counter = counterOf(startedMs);
  const appended: Array<{ path: string; lines: number }> = [];
  let lines = 0;
  let requests = 0;
  let bytes = 0;
  for (const { entry, lines: wanted } of targets) {
    const transcript = new Transcript(appendSink(join(home, entry.path)), counter);
    if (entry.provider === "claude") {
      const session: ClaudeSession = {
        sessionId: entry.sessionId,
        cwd: entry.cwd,
        parentUuid: null,
        context: 40_000,
      };
      while (transcript.records < wanted) claudeTurn(writer, transcript, session, clock);
    } else {
      // Ordinals and running totals start past anything the rollout already holds, as a resumed session's do.
      const start = 1e10 + salt * 1e8;
      const session: CodexSession = {
        sessionId: entry.sessionId,
        cwd: entry.cwd,
        ordinal: 10_000_000 + salt * 10_000,
        totals: usageFrom(start, 0),
      };
      while (transcript.records < wanted) codexTurn(writer, transcript, session, clock);
    }
    await transcript.close();
    appended.push({ path: entry.path, lines: transcript.records });
    lines += transcript.records;
    requests += transcript.requests;
    bytes += transcript.bytes;
  }
  return { startedAt: iso(startedMs), lines, requests, bytes, targets: appended };
};

const units = new Map([
  ["k", 1e3],
  ["m", 1e6],
  ["g", 1e9],
]);

/** Parses sizes such as 1.6g, 120m or 500000. */
export const parseSize = (value: string): number => {
  const match = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(value.trim());
  if (match === null) throw new Error(`not a size: ${value}`);
  return Math.round(Number(match[1]) * (units.get((match[2] ?? "").toLowerCase()) ?? 1));
};

export const readManifest = async (root: string): Promise<Manifest | null> => {
  const file = Bun.file(manifestPath(root));
  return (await file.exists()) ? decodeManifest(await file.text()) : null;
};

/** Cuts the lines earlier runs appended, so every run starts from the generated transcripts. Returns the files cut. */
export const removeAppends = async (root: string, manifest: Manifest) => {
  const grown = await Promise.all(
    manifest.conversations.map(async (entry) => {
      const path = join(homeOf(root), entry.path);
      return (await stat(path)).size > entry.bytes ? { path, bytes: entry.bytes } : null;
    }),
  );
  const cut = grown.filter((file) => file !== null);
  await Promise.all(cut.map((file) => truncate(file.path, file.bytes)));
  return cut.length;
};

const defaultRoot = "/tmp/claude-1001/turnstash-bench";

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      root: { type: "string", default: defaultRoot },
      size: { type: "string", default: "1.6g" },
      giants: { type: "string", default: "2" },
      "giant-size": { type: "string", default: "110m" },
      days: { type: "string", default: "180" },
      seed: { type: "string", default: "1" },
    },
  });
  const root = resolve(values.root);
  if (positionals[0] === "append") {
    const manifest = await readManifest(root);
    if (manifest === null) throw new Error(`no manifest under ${root}; generate first`);
    console.log(JSON.stringify(await appendRecent(root, manifest, Date.now() % 1000), null, 2));
  } else {
    const scale: DatasetScale = {
      totalBytes: parseSize(values.size),
      giants: Number(values.giants),
      giantBytes: parseSize(values["giant-size"]),
      days: Number(values.days),
      seed: Number(values.seed),
    };
    const started = performance.now();
    let reported = 0;
    const manifest = await generate(root, scale, Date.now(), (written) => {
      if (written - reported < 100e6) return;
      reported = written;
      console.error(`wrote ${(written / 1e6).toFixed(0)} MB`);
    });
    const { conversations: _conversations, ...summary } = manifest;
    console.log(
      JSON.stringify({ ...summary, seconds: (performance.now() - started) / 1000 }, null, 2),
    );
  }
}
