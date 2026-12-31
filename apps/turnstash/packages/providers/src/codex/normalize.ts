import {
  accountKeyOf,
  isJsonArray as isArray,
  isJsonObject as isObject,
  isOmittedBlob,
  isoTimestampOf,
  jsonCount,
  jsonNumber as numberOf,
  jsonString as stringOf,
  type LimitSample,
  parseJsonObject,
  sameLimitWindow,
  type MessagePart,
  type NormalizedConversation,
  type NormalizedMessage,
  type NormalizedRequest,
  type Normalizer,
  type RequestSpeed,
  type Role,
  type SourceRecordRow,
  type StreamId,
  type Usage,
  type UsageBasis,
  withJsonField,
} from "@aqt/turnstash-core";
import { Option, type Schema } from "effect";

import {
  defined,
  imageOf,
  messageOf,
  textsOf,
  toolLog,
  toolStatusOf,
  uniqueBy,
  usageOf,
} from "../build.ts";

const rolloutUuid =
  /rollout-[^/]*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

const natural = (value: number): number => (value > 0 ? Math.trunc(value) : 0);

const isoOf = (value: Schema.Json | undefined): string | undefined =>
  isoTimestampOf(stringOf(value));

const limitSampleOf = (
  window: Schema.Json | undefined,
  observedAt: string,
  plan: string | undefined,
  account: string | undefined,
): LimitSample | undefined => {
  if (!isObject(window)) return undefined;
  const usedPercent = numberOf(window["used_percent"]);
  const windowMinutes = numberOf(window["window_minutes"]);
  const resetsAtSeconds = numberOf(window["resets_at"]);
  if (usedPercent === undefined || windowMinutes === undefined || resetsAtSeconds === undefined)
    return undefined;
  if (!Number.isInteger(windowMinutes) || windowMinutes <= 0) return undefined;
  const resetsAt = isoTimestampOf(resetsAtSeconds * 1000);
  if (resetsAt === undefined) return undefined;
  return defined({
    windowMinutes,
    observedAt,
    usedPercent: Math.min(100, Math.max(0, usedPercent)),
    resetsAt,
    plan,
    account,
  });
};

interface Envelope {
  readonly streamId: string;
  readonly recordKey: string;
  readonly ordinal: number | undefined;
  readonly key: string;
  readonly timestamp: string | undefined;
  readonly type: string;
  readonly payload: Schema.JsonObject;
}

const envelopeOf = (row: SourceRecordRow): Envelope | undefined => {
  const line = parseJsonObject(row.payload);
  if (line === undefined) return undefined;
  const type = stringOf(line["type"]);
  const ordinal = numberOf(line["ordinal"]);
  const payload = line["payload"];
  if (type === undefined || !isObject(payload)) return undefined;
  return {
    streamId: row.streamId,
    recordKey: row.recordKey,
    ordinal,
    key: ordinal === undefined ? `offset:${row.recordKey}` : `ordinal:${ordinal}`,
    timestamp: isoOf(line["timestamp"]),
    type,
    payload,
  };
};

const orderedEnvelopes = (records: ReadonlyArray<SourceRecordRow>): ReadonlyArray<Envelope> => {
  const envelopes = records.flatMap((row) => {
    const envelope = envelopeOf(row);
    return envelope === undefined ? [] : [envelope];
  });
  const hasOrdinals = envelopes.every((envelope) => envelope.ordinal !== undefined);
  envelopes.sort(
    (a, b) =>
      (hasOrdinals ? (a.ordinal ?? 0) - (b.ordinal ?? 0) : 0) ||
      Number(a.recordKey) - Number(b.recordKey) ||
      a.streamId.localeCompare(b.streamId),
  );
  return uniqueBy(envelopes, (envelope) => envelope.key);
};

const uniqueKey = (used: Set<string>, base: string): string => {
  let key = base;
  let suffix = 2;
  while (used.has(key)) {
    key = `${base}#${suffix}`;
    suffix += 1;
  }
  used.add(key);
  return key;
};

// Codex replays instructions and environment notes as user messages; they are context, not prompts.
const contextPrefix =
  /^\s*(?:<environment_context>|<user_instructions>|<turn_aborted>|<permissions_instructions>|# AGENTS\.md instructions)/;
const isContextMessage = (parts: ReadonlyArray<MessagePart>): boolean =>
  parts.every((part) => part.type === "text") &&
  parts.some((part) => part.type === "text" && contextPrefix.test(part.text));

const roleOf = (value: string | undefined): Role | undefined => {
  switch (value) {
    case "user":
      return "user";
    case "assistant":
      return "assistant";
    case "developer":
    case "system":
      return "system";
    default:
      return undefined;
  }
};

const dataUri = /^data:([^;,]+)?(;base64)?,(.*)$/s;

const imagePartOf = (item: Schema.JsonObject): MessagePart => {
  const url = item["image_url"];
  if (isOmittedBlob(url)) return imageOf(url, url.mediaType);
  const match = dataUri.exec(stringOf(url) ?? "");
  return imageOf(match?.[3], match?.[1]);
};

const partsOfContent = (content: ReadonlyArray<Schema.Json>): ReadonlyArray<MessagePart> =>
  content.flatMap((item) => {
    if (!isObject(item)) return [];
    if (stringOf(item["type"]) === "input_image") return [imagePartOf(item)];
    const text = stringOf(item["text"]);
    return text === undefined ? [] : [{ type: "text" as const, text }];
  });

const outputTextOf = (value: Schema.Json | undefined): string | null => {
  if (typeof value === "string") return value;
  if (isArray(value)) return textsOf(value).join("\n");
  return value === undefined || value === null ? null : JSON.stringify(value);
};

// The headers Codex writes above an output; the text below them comes from the program and may say anything.
const failedShell = /^Exit code: (?!0\n)-?\d+\nWall time: /;
const failedProcess = /^(?:Chunk ID: .*\n)?Wall time: .*\nProcess exited with code (?!0\n)-?\d+\n/;
const failedScript = /^Script failed\nWall time /;
const runningScript = /^Script running with cell ID (\S+)\n/;

// A command result a script printed whole, which starts a line of the script's output.
const failedResult =
  /^\{(?:"chunk_id":"[^"]*",)?"wall_time_seconds":[\d.e-]+,"exit_code":(?!0\b)-?\d+/m;

const isNonzero = (exitCode: Schema.Json | undefined): boolean => (numberOf(exitCode) ?? 0) !== 0;

// Older versions wrapped the output in JSON.
const wrappedFailed = (output: string): boolean => {
  const metadata = output.startsWith('{"output":')
    ? parseJsonObject(output)?.["metadata"]
    : undefined;
  return isObject(metadata) && isNonzero(metadata["exit_code"]);
};

// Other tools, such as one of an MCP server that returns a log, may start with the same text.
const outputFailed = (tool: string | undefined, output: string | null): boolean => {
  if (output === null) return false;
  switch (tool) {
    case "exec":
    case "wait":
      return (
        failedScript.test(output) || (output.startsWith("Script ") && failedResult.test(output))
      );
    case "exec_command":
    case "write_stdin":
      return failedProcess.test(output);
    case "shell":
    case "shell_command":
    case "apply_patch":
      return failedShell.test(output) || wrappedFailed(output);
    default:
      return false;
  }
};

/** Whether the output of a Codex tool says that the call failed. Codex reports it as completed either way. */
export const codexOutputFailed = (tool: string, output: Schema.Json | undefined): boolean =>
  outputFailed(tool, outputTextOf(output));

const toolNameOf = (payload: Schema.JsonObject): string => {
  const name = stringOf(payload["name"]) ?? "unknown";
  const namespace = stringOf(payload["namespace"]);
  return namespace !== undefined && namespace.startsWith("mcp__") ? `${namespace}__${name}` : name;
};

const tierSpeeds: ReadonlyMap<string, RequestSpeed> = new Map([
  ["default", "standard"],
  ["priority", "fast"],
  ["fast", "fast"],
  ["ultrafast", "ultrafast"],
]);

// Codex omits service_tier when it requested none, which is served as standard.
const speedOfTier = (tier: Schema.Json | undefined): RequestSpeed =>
  tier === undefined || tier === null
    ? "standard"
    : (tierSpeeds.get(stringOf(tier) ?? "") ?? "unknown");

const usageFields = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
] as const;

const tokenUsageOf = (value: Schema.Json | undefined): Usage | undefined => {
  if (!isObject(value)) return undefined;
  const total = jsonCount(value["input_tokens"]);
  const cacheReadTokens = Math.min(jsonCount(value["cached_input_tokens"]), total);
  const cacheWriteTokens = Math.min(
    jsonCount(value["cache_write_input_tokens"]),
    total - cacheReadTokens,
  );
  return usageOf({
    inputTokens: total - cacheReadTokens - cacheWriteTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens: jsonCount(value["output_tokens"]),
    reasoningTokens: jsonCount(value["reasoning_output_tokens"]),
  });
};

const subtractTotals = (
  current: Schema.JsonObject,
  previous: Schema.JsonObject | undefined,
): Schema.JsonObject =>
  Object.fromEntries(
    usageFields.map((field) => [
      field,
      natural((numberOf(current[field]) ?? 0) - (numberOf(previous?.[field]) ?? 0)),
    ]),
  );

const parentKeyOf = (meta: Schema.JsonObject, conversationKey: string): string | undefined => {
  const source = meta["source"];
  const subagent = isObject(source) ? source["subagent"] : undefined;
  const spawn = isObject(subagent) ? subagent["thread_spawn"] : undefined;
  const parent =
    stringOf(meta["forked_from_id"]) ??
    stringOf(meta["parent_thread_id"]) ??
    (isObject(spawn) ? stringOf(spawn["parent_thread_id"]) : undefined) ??
    stringOf(meta["session_id"]);
  return parent === undefined || parent.toLowerCase() === conversationKey.toLowerCase()
    ? undefined
    : parent;
};

const replayWindowMs = 5_000;

const normalize = (
  conversationKey: string,
  records: ReadonlyArray<SourceRecordRow>,
): NormalizedConversation | null => {
  const envelopes = orderedEnvelopes(records);
  if (envelopes.length === 0) return null;

  const meta = envelopes.find((envelope) => envelope.type === "session_meta")?.payload;
  const times = envelopes.flatMap((envelope) =>
    envelope.timestamp === undefined ? [] : [envelope.timestamp],
  );
  const startedAt = times[0] ?? isoOf(meta?.["timestamp"]);
  const endedAt = times[times.length - 1] ?? startedAt;
  if (startedAt === undefined || endedAt === undefined) return null;

  const parentConversationKey = meta === undefined ? undefined : parentKeyOf(meta, conversationKey);
  // A fork can hold copies of the parent's records, which keep the parent's thread id.
  const isOwn = (payload: Schema.JsonObject) => {
    const threadId = stringOf(payload["thread_id"]);
    return threadId === undefined || threadId.toLowerCase() === conversationKey.toLowerCase();
  };
  const isOwnUsageRecord = (envelope: Envelope) =>
    envelope.type === "token_usage_record" && isOwn(envelope.payload);
  const hasUsageRecords = envelopes.some(isOwnUsageRecord);
  const git = meta?.["git"];
  const routeHint = stringOf(meta?.["model_provider"]);
  const accountId = stringOf(meta?.["creator_account_id"]);
  const account =
    accountId === undefined
      ? undefined
      : accountKeyOf(accountId, stringOf(meta?.["creator_user_id"]) ?? "");

  // A fork replays the parent's history with fresh timestamps; without response ids there is
  // nothing else to tell a replayed usage record from one this thread paid for.
  const replayCutoff =
    parentConversationKey !== undefined && !hasUsageRecords
      ? Date.parse(isoOf(meta?.["timestamp"]) ?? startedAt) + replayWindowMs
      : undefined;

  const messages: Array<NormalizedMessage> = [];
  const messageKeys = new Set<string>();
  const tools = toolLog();
  // Code-mode scripts whose output has not arrived, with the time each one started.
  const openScripts = new Map<string, number>();
  // Start times of scripts that returned while still running, by cell id; a later wait continues one.
  const runningScripts = new Map<string, number>();
  const requests: Array<NormalizedRequest> = [];
  const requestKeys = new Set<string>();

  let turnModel: string | undefined;
  let settingsModel: string | undefined;
  let speed: RequestSpeed | undefined;
  let lastAssistantKey: string | undefined;
  let previousInfo: string | undefined;
  let previousTotals: Schema.JsonObject | undefined;
  let previousTotalTokens: number | null = null;
  const limitSamples: Array<LimitSample> = [];
  const latestLimit = new Map<number, { first: LimitSample; lastIndex: number }>();

  const pushMessage = (
    base: string,
    role: Role,
    createdAt: string,
    parts: ReadonlyArray<MessagePart>,
  ): string => {
    const messageKey = uniqueKey(messageKeys, base);
    messages.push(messageOf({ messageKey, seq: messages.length, role, createdAt, parts }));
    if (role === "assistant") lastAssistantKey = messageKey;
    return messageKey;
  };

  const pushRequest = (
    requestKey: string,
    usage: Usage,
    usageBasis: UsageBasis,
    requestedAt: string,
    recordKey: string,
    infoModel: string | undefined,
  ) => {
    if (requestKeys.has(requestKey)) return;
    requestKeys.add(requestKey);
    requests.push(
      defined({
        requestKey,
        messageKey: lastAssistantKey,
        modelRaw: turnModel ?? settingsModel ?? infoModel ?? "unknown",
        routeHint,
        requestedAt,
        usage,
        usageBasis,
        speed,
        sourceRecordKey: recordKey,
      }),
    );
  };

  const openTool = (envelope: Envelope, at: string, name: string, input: Schema.Json) => {
    const toolKey = stringOf(envelope.payload["call_id"]) ?? envelope.key;
    const status = toolStatusOf(envelope.payload["status"]);
    if (tools.get(toolKey) !== undefined) {
      tools.record(toolKey, { name, input, status });
      return;
    }
    const messageKey = pushMessage(
      stringOf(envelope.payload["id"]) ?? envelope.key,
      "assistant",
      at,
      [{ type: "tool_call", toolKey, name, input }],
    );
    tools.record(toolKey, { messageKey, name, input, status, startedAt: at });
    const cellId = name === "wait" && isObject(input) ? stringOf(input["cell_id"]) : undefined;
    if (name === "exec" || name === "wait")
      openScripts.set(toolKey, runningScripts.get(cellId ?? "") ?? Date.parse(at));
  };

  // A script may print no exit code, and the event of a command it ran does not name the script.
  // A command counts only when it started while exactly one script was open.
  const handleCommandEnd = (payload: Schema.JsonObject) => {
    const item = payload["item"];
    const startedAtMs = numberOf(payload["started_at_ms"]);
    if (!isObject(item) || item["type"] !== "CommandExecution" || startedAtMs === undefined) return;
    if (!isNonzero(item["exit_code"])) return;
    const candidates = [...openScripts].filter(([, openedAt]) => openedAt <= startedAtMs);
    const [script] = candidates;
    if (script !== undefined && candidates.length === 1)
      tools.record(script[0], { status: "error" });
  };

  const closeTool = (envelope: Envelope, at: string) => {
    const toolKey = stringOf(envelope.payload["call_id"]) ?? envelope.key;
    const output = outputTextOf(envelope.payload["output"]);
    const opened = tools.get(toolKey);
    const status =
      outputFailed(opened?.name, output) || opened?.status === "error"
        ? "error"
        : (toolStatusOf(envelope.payload["status"]) ?? "ok");
    const scriptStart = openScripts.get(toolKey);
    const cellId = runningScript.exec(output ?? "")?.[1];
    if (scriptStart !== undefined && cellId !== undefined) runningScripts.set(cellId, scriptStart);
    openScripts.delete(toolKey);
    const messageKey = pushMessage(stringOf(envelope.payload["id"]) ?? envelope.key, "tool", at, [
      { type: "tool_result", toolKey, output, isError: status === "error" },
    ]);
    tools.record(toolKey, {
      messageKey: opened?.messageKey ?? messageKey,
      output,
      status,
      endedAt: at,
    });
  };

  const handleResponseItem = (envelope: Envelope, at: string) => {
    const payload = envelope.payload;
    switch (stringOf(payload["type"])) {
      case "message": {
        const role = roleOf(stringOf(payload["role"]));
        const content = payload["content"];
        const parts = partsOfContent(isArray(content) ? content : []);
        if (role === undefined || parts.length === 0) return;
        pushMessage(
          stringOf(payload["id"]) ?? envelope.key,
          role === "user" && isContextMessage(parts) ? "system" : role,
          at,
          parts,
        );
        return;
      }
      case "reasoning": {
        const text = textsOf(payload["summary"]).join("\n");
        if (text.length === 0) return;
        pushMessage(stringOf(payload["id"]) ?? envelope.key, "assistant", at, [
          { type: "thinking", text },
        ]);
        return;
      }
      case "function_call": {
        const args = stringOf(payload["arguments"]);
        const input = args === undefined ? null : (parseJsonObject(args) ?? args);
        openTool(envelope, at, toolNameOf(payload), input);
        return;
      }
      case "custom_tool_call": {
        openTool(envelope, at, toolNameOf(payload), stringOf(payload["input"]) ?? null);
        return;
      }
      case "function_call_output":
      case "custom_tool_call_output": {
        closeTool(envelope, at);
        return;
      }
      case "web_search_call": {
        openTool(envelope, at, "web_search", payload["action"] ?? null);
        return;
      }
    }
  };

  // Keep the endpoints of unchanged runs so freshness survives deduplication.
  const handleRateLimits = (envelope: Envelope, at: string) => {
    if (replayCutoff !== undefined && Date.parse(at) < replayCutoff) return;
    const limits = envelope.payload["rate_limits"];
    if (!isObject(limits)) return;
    const limitId = stringOf(limits["limit_id"]);
    if (limitId !== undefined && limitId !== "codex") return;
    const plan = stringOf(limits["plan_type"]);
    for (const window of [limits["primary"], limits["secondary"]]) {
      const sample = limitSampleOf(window, at, plan, account);
      if (sample === undefined) continue;
      const latest = latestLimit.get(sample.windowMinutes);
      if (
        latest !== undefined &&
        latest.first.usedPercent === sample.usedPercent &&
        latest.first.plan === sample.plan &&
        sameLimitWindow(latest.first.resetsAt, sample.resetsAt)
      ) {
        if (limitSamples[latest.lastIndex] === latest.first) {
          latest.lastIndex = limitSamples.length;
          limitSamples.push(sample);
        } else {
          limitSamples[latest.lastIndex] = sample;
        }
        continue;
      }
      latestLimit.set(sample.windowMinutes, { first: sample, lastIndex: limitSamples.length });
      limitSamples.push(sample);
    }
  };

  const handleTokenCount = (envelope: Envelope, at: string) => {
    const info = envelope.payload["info"];
    if (!isObject(info)) return;
    const serialized = JSON.stringify(info);
    if (serialized === previousInfo) return;
    const totals = isObject(info["total_token_usage"]) ? info["total_token_usage"] : undefined;
    const totalTokens = numberOf(totals?.["total_tokens"]);
    if (totalTokens !== undefined && totalTokens === previousTotalTokens) return;

    const last = info["last_token_usage"];
    const usage = isObject(last)
      ? tokenUsageOf(last)
      : totals === undefined
        ? undefined
        : tokenUsageOf(subtractTotals(totals, previousTotals));

    previousInfo = serialized;
    if (totals !== undefined) previousTotals = totals;
    if (totalTokens !== undefined) previousTotalTokens = totalTokens;
    if (usage === undefined) return;
    if (replayCutoff !== undefined && Date.parse(at) < replayCutoff) return;

    pushRequest(
      envelope.key,
      usage,
      isObject(last) ? "reported" : "cumulative_delta",
      at,
      envelope.recordKey,
      stringOf(info["model"]) ?? stringOf(info["model_name"]),
    );
  };

  for (const envelope of envelopes) {
    const at = envelope.timestamp ?? startedAt;
    switch (envelope.type) {
      case "turn_context": {
        turnModel = stringOf(envelope.payload["model"]) ?? turnModel;
        break;
      }
      case "response_item": {
        handleResponseItem(envelope, at);
        break;
      }
      case "event_msg": {
        const kind = stringOf(envelope.payload["type"]);
        if (kind === "thread_settings_applied") {
          const settings = envelope.payload["thread_settings"];
          if (isObject(settings) && isOwn(envelope.payload)) {
            settingsModel = stringOf(settings["model"]) ?? settingsModel;
            speed = speedOfTier(settings["service_tier"]);
          }
        } else if (kind === "item_completed") {
          handleCommandEnd(envelope.payload);
        } else if (kind === "token_count") {
          handleRateLimits(envelope, at);
          if (!hasUsageRecords) handleTokenCount(envelope, at);
        }
        break;
      }
      case "token_usage_record": {
        if (!isOwnUsageRecord(envelope)) break;
        const usage = tokenUsageOf(envelope.payload["usage"]);
        if (usage === undefined) break;
        pushRequest(
          stringOf(envelope.payload["response_id"]) ?? envelope.key,
          usage,
          "reported",
          at,
          envelope.recordKey,
          undefined,
        );
        break;
      }
    }
  }

  const toolExecutions = tools.all();
  if (messages.length === 0 && toolExecutions.length === 0 && requests.length === 0) return null;

  return defined({
    conversationKey,
    parentConversationKey,
    projectPath: stringOf(meta?.["cwd"]),
    gitBranch: isObject(git) ? stringOf(git["branch"]) : undefined,
    clientVersion: stringOf(meta?.["cli_version"]),
    startedAt,
    endedAt,
    messages,
    toolExecutions,
    requests,
    limitSamples: limitSamples.length === 0 ? undefined : limitSamples,
  });
};

// Event messages whose every field is copied or derived from a response item. Other kinds, including
// item_completed and the tool end events, carry turn ids, timings or output that no response item holds.
const repeatedEvents = new Set(["agent_message", "agent_reasoning", "agent_reasoning_raw_content"]);

const withoutKey = (object: Schema.JsonObject, key: string): Schema.JsonObject =>
  Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

// A repeated event keeps its envelope and kind, so ordering and record keys stay as they were. Reasoning
// loses its encrypted copy, which only the Codex API can read.
const trim = (_streamId: StreamId, payload: string): string => {
  const line = parseJsonObject(payload);
  const body = line?.["payload"];
  if (line === undefined || !isObject(body)) return payload;
  const kind = stringOf(body["type"]);
  if (line["type"] === "event_msg" && kind !== undefined && repeatedEvents.has(kind))
    return JSON.stringify(withJsonField(line, "payload", { type: kind }));
  if (line["type"] === "response_item" && kind === "reasoning" && "encrypted_content" in body)
    return JSON.stringify(withJsonField(line, "payload", withoutKey(body, "encrypted_content")));
  return payload;
};

export const codexNormalizer: Normalizer = {
  id: "codex",
  parserVersion: 8,
  conversationKeyOf: (streamId) => {
    const uuid = rolloutUuid.exec(streamId)?.[1];
    return uuid === undefined ? Option.none() : Option.some(uuid.toLowerCase());
  },
  normalize,
  trim,
};
