import {
  isJsonObject,
  isoTimestampOf as isoOf,
  jsonArrayAt as arrayAt,
  jsonNumberAt as numberAt,
  jsonObjectAt as objectAt,
  jsonStringAt as stringAt,
  parseJsonObject,
  sqliteTableOf,
  storedBlobOf,
  streamPartsOf,
  emptyUsage,
  type MessagePart,
  type NormalizedConversation,
  type NormalizedMessage,
  type NormalizedRequest,
  type NormalizedToolExecution,
  type Normalizer,
  type Role,
  type SourceRecordRow,
  type StreamId,
  type Usage,
  withJsonField,
} from "@aqt/turnstash-core";
import { Option, Predicate, type Schema } from "effect";

import { defined, messageOf, textsOf, toolStatusOf, usageOf } from "../build.ts";

type Json = Schema.Json;

const naturalOf = (value: Json | undefined): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

// OpenCode stamps are epoch ms, except very old rows that still hold epoch seconds.
const epochMillis = (value: Json | undefined): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const millis = Math.round(value < 1e12 ? value * 1000 : value);
  return millis > 8.64e15 ? undefined : millis;
};

type SourceKind =
  | "session_v2"
  | "session_message"
  | "session"
  | "message"
  | "part"
  | "file_session"
  | "file_message"
  | "file_part";

const sqliteTables = new Set(["session_v2", "session_message", "session", "message", "part"]);
const sessionKinds = new Set<SourceKind>(["session_v2", "session", "file_session"]);

const isSqliteKind = (value: string): value is SourceKind => sqliteTables.has(value);

const kindOfStream = (streamId: StreamId): SourceKind | undefined => {
  const stream = streamPartsOf(streamId);
  if (stream?.kind === "sqlite") {
    const table = sqliteTableOf(stream);
    return table !== undefined && isSqliteKind(table) ? table : undefined;
  }
  if (stream?.kind !== "json") return undefined;
  const { relativePath } = stream;
  if (relativePath.startsWith("storage/session/")) return "file_session";
  if (relativePath.startsWith("storage/message/")) return "file_message";
  if (relativePath.startsWith("storage/part/")) return "file_part";
  return undefined;
};

const conversationKeyOf = (streamId: StreamId, payload: string): Option.Option<string> => {
  const kind = kindOfStream(streamId);
  if (kind === undefined) return Option.none();
  const row = parseJsonObject(payload);
  if (row === undefined) return Option.none();
  const key = sessionKinds.has(kind)
    ? stringAt(row, "id")
    : stringAt(row, "session_id", "sessionID");
  return key === undefined ? Option.none() : Option.some(key);
};

interface Entry {
  readonly kind: SourceKind;
  readonly id: string;
  readonly messageId: string | undefined;
  readonly row: Schema.JsonObject;
  readonly data: Schema.JsonObject;
  readonly seq: number;
  readonly createdAt: number | undefined;
  readonly updatedAt: number;
  readonly recordKey: string;
  readonly observedAt: string;
  readonly payload: string;
}

// A `data` column is TEXT holding JSON on most builds and a BLOB on some, which arrives base64.
const dataOf = (kind: SourceKind, row: Schema.JsonObject): Schema.JsonObject | undefined => {
  if (sessionKinds.has(kind) || kind === "file_message" || kind === "file_part") return row;
  const value = row["data"];
  if (isJsonObject(value)) return value;
  if (typeof value !== "string") return undefined;
  return parseJsonObject(value) ?? parseJsonObject(Buffer.from(value, "base64").toString("utf8"));
};

const entryOf = (record: SourceRecordRow): Entry | undefined => {
  const kind = kindOfStream(record.streamId);
  if (kind === undefined) return undefined;
  const row = parseJsonObject(record.payload);
  if (row === undefined) return undefined;
  const id = stringAt(row, "id");
  if (id === undefined) return undefined;
  const data = dataOf(kind, row);
  if (data === undefined) return undefined;
  const rowTime = objectAt(row, "time");
  const dataTime = objectAt(data, "time");
  const createdAt =
    epochMillis(row["time_created"]) ??
    epochMillis(rowTime?.["created"]) ??
    epochMillis(dataTime?.["created"]);
  return {
    kind,
    id,
    messageId: stringAt(row, "message_id", "messageID"),
    row,
    data,
    seq: numberAt(row, "seq") ?? 0,
    createdAt,
    updatedAt:
      epochMillis(row["time_updated"]) ?? epochMillis(rowTime?.["updated"]) ?? createdAt ?? 0,
    recordKey: record.recordKey,
    observedAt: record.observedAt,
    payload: record.payload,
  };
};

// Rows mutate while a turn streams, and two machines can hold different versions of the same row.
const latestOf = (a: Entry, b: Entry): Entry => {
  // The file store survives migration, but SQLite is the store the CLI continues to update.
  if (a.kind === "part" && b.kind === "file_part") return a;
  if (a.kind === "file_part" && b.kind === "part") return b;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  if (a.observedAt !== b.observedAt) return a.observedAt > b.observedAt ? a : b;
  // Ties compare the trimmed form, so a stored record picks the same version before and after trimming.
  return trimmedPayload(a.kind, a.payload) >= trimmedPayload(b.kind, b.payload) ? a : b;
};

const builtinTools = new Set(
  "shell read edit grep write websearch webfetch bash glob todowrite apply_patch skill subagent question task".split(
    " ",
  ),
);

const canonicalToolName = (name: string): string => {
  const separator = name.indexOf("_");
  if (separator <= 0 || name.startsWith("mcp__") || builtinTools.has(name)) return name;
  return `mcp__${name.slice(0, separator)}__${name.slice(separator + 1)}`;
};

const toolOutputOf = (state: Schema.JsonObject): string | null => {
  const output = state["output"];
  if (typeof output === "string") return output;
  const texts = textsOf(state["content"]);
  if (texts.length > 0) return texts.join("\n");
  const error = state["error"];
  if (error === undefined || error === null) return null;
  return typeof error === "string" ? error : JSON.stringify(error);
};

interface Built {
  readonly parts: Array<MessagePart>;
  readonly tools: Array<NormalizedToolExecution>;
}

// Some models number tool calls per message (Kimi's `functions.read:6`), so a call id can repeat within a
// message and across a session. A repeat is qualified by its message, then counted; a first use keeps its key.
const freeKey = (toolKey: string, messageKey: string, used: Set<string>): string => {
  const qualified = `${toolKey}@${messageKey}`;
  let key = toolKey;
  for (let count = 1; used.has(key); count += 1)
    key = count === 1 ? qualified : `${qualified}#${count}`;
  used.add(key);
  return key;
};

const appendTool = (
  built: Built,
  messageKey: string,
  item: Schema.JsonObject,
  fallbackKey: string,
  usedKeys: Set<string>,
): void => {
  const toolKey = freeKey(
    stringAt(item, "id", "callID", "callId") ?? fallbackKey,
    messageKey,
    usedKeys,
  );
  const name = canonicalToolName(stringAt(item, "name", "tool") ?? "unknown");
  const state = objectAt(item, "state") ?? {};
  const time = objectAt(state, "time") ?? objectAt(item, "time");
  const input = state["input"] ?? null;
  const output = toolOutputOf(state);
  // OpenCode calls a shell command that exits nonzero completed.
  const exitCode = numberAt(objectAt(state, "metadata") ?? {}, "exit") ?? 0;
  const status = exitCode === 0 ? (toolStatusOf(state["status"]) ?? "unknown") : "error";
  const isError = status === "error" ? true : undefined;
  built.parts.push({ type: "tool_call", toolKey, name, input });
  if (output !== null || isError)
    built.parts.push(defined({ type: "tool_result", toolKey, output, isError }));
  built.tools.push(
    defined({
      toolKey,
      messageKey,
      name,
      input,
      output,
      status,
      startedAt: isoOf(epochMillis(time?.["created"]) ?? epochMillis(time?.["start"])),
      endedAt: isoOf(epochMillis(time?.["completed"]) ?? epochMillis(time?.["end"])),
    }),
  );
};

interface ModelRef {
  readonly modelRaw: string;
  readonly routeHint: string | undefined;
}

const modelOf = (source: Schema.JsonObject): ModelRef | undefined => {
  const nested = objectAt(source, "model");
  const providerId =
    stringAt(nested ?? source, "providerID", "provider_id") ?? stringAt(source, "providerID");
  const modelId =
    nested === undefined ? stringAt(source, "modelID", "model_id") : stringAt(nested, "id");
  if (modelId === undefined) return undefined;
  return {
    modelRaw: providerId === undefined ? modelId : `${providerId}/${modelId}`,
    routeHint: providerId,
  };
};

// The session row keeps its model as a JSON string in a TEXT column.
const sessionModelOf = (session: Entry | undefined): ModelRef | undefined => {
  if (session === undefined) return undefined;
  const value = session.row["model"];
  const model = isJsonObject(value)
    ? value
    : typeof value === "string"
      ? parseJsonObject(value)
      : undefined;
  return model === undefined ? undefined : modelOf({ model });
};

const messageUsageOf = (data: Schema.JsonObject): Usage | undefined => {
  const tokens = objectAt(data, "tokens");
  if (tokens !== undefined) {
    const cache = objectAt(tokens, "cache");
    const reasoningTokens = naturalOf(tokens["reasoning"]);
    return usageOf({
      inputTokens: naturalOf(tokens["input"]),
      cacheReadTokens: naturalOf(cache?.["read"]),
      cacheWriteTokens: naturalOf(cache?.["write"]),
      outputTokens: naturalOf(tokens["output"]) + reasoningTokens,
      reasoningTokens,
    });
  }
  const usage = objectAt(data, "usage");
  if (usage === undefined) return undefined;
  return usageOf({
    inputTokens: naturalOf(usage["input_tokens"]),
    cacheReadTokens: naturalOf(usage["cache_read_input_tokens"]),
    cacheWriteTokens: naturalOf(usage["cache_creation_input_tokens"]),
    outputTokens: naturalOf(usage["output_tokens"]),
  });
};

const totalOf = (usage: Usage): number =>
  usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens;

interface RequestInput {
  readonly requestKey: string;
  readonly recordKey: string;
  readonly data: Schema.JsonObject;
  readonly requestedAt: number | undefined;
  readonly sessionModel: ModelRef | undefined;
  readonly hasContent: boolean;
}

const requestOf = (
  message: Entry,
  { requestKey, recordKey, data, requestedAt, sessionModel, hasContent }: RequestInput,
): ReadonlyArray<NormalizedRequest> => {
  const usage = messageUsageOf(data);
  const billed =
    (numberAt(data, "cost") ?? 0) > 0 ||
    (usage !== undefined && (hasContent || totalOf(usage) > 0));
  if (!billed) return [];
  const model = modelOf(data) ?? sessionModel;
  return [
    defined({
      requestKey,
      messageKey: message.id,
      modelRaw: model?.modelRaw ?? "unknown",
      routeHint: model?.routeHint,
      requestedAt: isoOf(requestedAt) ?? message.observedAt,
      usage: usage ?? emptyUsage,
      usageBasis: "reported",
      sourceRecordKey: recordKey,
    }),
  ];
};

const rollupRequestOf = (session: Entry): NormalizedRequest | undefined => {
  const reasoningTokens = naturalOf(session.row["tokens_reasoning"]);
  const usage = usageOf({
    inputTokens: naturalOf(session.row["tokens_input"]),
    cacheReadTokens: naturalOf(session.row["tokens_cache_read"]),
    cacheWriteTokens: naturalOf(session.row["tokens_cache_write"]),
    outputTokens: naturalOf(session.row["tokens_output"]) + reasoningTokens,
    reasoningTokens,
  });
  const cost = numberAt(session.row, "cost") ?? 0;
  if (totalOf(usage) === 0 && cost <= 0) return undefined;
  const model = sessionModelOf(session);
  return defined({
    requestKey: "session-level",
    modelRaw: model?.modelRaw ?? "unknown",
    routeHint: model?.routeHint,
    requestedAt: isoOf(session.createdAt) ?? session.observedAt,
    usage,
    usageBasis: "estimated",
    sourceRecordKey: session.recordKey,
  });
};

const v2Roles: Record<string, Role> = {
  user: "user",
  assistant: "assistant",
  compaction: "assistant",
  synthetic: "system",
  system: "system",
  skill: "system",
};

const legacyRoles: Record<string, Role> = {
  user: "user",
  assistant: "assistant",
  system: "system",
  tool: "tool",
};

interface MessageBuild {
  readonly message: NormalizedMessage;
  readonly tools: ReadonlyArray<NormalizedToolExecution>;
  readonly requests: ReadonlyArray<NormalizedRequest>;
}

const entryMessage = (
  entry: Entry,
  seq: number,
  role: Role,
  parts: ReadonlyArray<MessagePart>,
  parentMessageKey?: string,
): NormalizedMessage =>
  messageOf({
    messageKey: entry.id,
    seq,
    role,
    parentMessageKey,
    createdAt: isoOf(entry.createdAt) ?? entry.observedAt,
    parts,
  });

const buildV2Message = (
  entry: Entry,
  seq: number,
  sessionModel: ModelRef | undefined,
  usedKeys: Set<string>,
): MessageBuild => {
  const type = stringAt(entry.row, "type") ?? "assistant";
  const built: Built = { parts: [], tools: [] };
  const text = stringAt(entry.data, "text");
  if (text !== undefined) built.parts.push({ type: "text", text });
  const files = arrayAt(entry.data, "files");
  const otherFiles: Array<Json> = [];
  for (const file of files) {
    const mediaType = isJsonObject(file) ? stringAt(file, "mime") : undefined;
    if (isJsonObject(file) && mediaType?.startsWith("image/") === true)
      built.parts.push({ type: "image", mediaType, ...storedBlobOf(file["data"]) });
    else otherFiles.push(file);
  }
  if (otherFiles.length > 0) built.parts.push({ type: "opaque", kind: "files", data: otherFiles });
  if (type !== "user" && type !== "assistant") {
    built.parts.push({ type: "opaque", kind: type, data: entry.data });
  }
  for (const [index, item] of arrayAt(entry.data, "content").entries()) {
    if (!isJsonObject(item)) continue;
    const itemType = stringAt(item, "type");
    const itemText = stringAt(item, "text");
    if (itemType === "text" && itemText !== undefined)
      built.parts.push({ type: "text", text: itemText });
    else if (itemType === "reasoning" && itemText !== undefined) {
      built.parts.push({ type: "thinking", text: itemText });
    } else if (itemType === "tool")
      appendTool(built, entry.id, item, `${entry.id}:${index}`, usedKeys);
    else built.parts.push({ type: "opaque", kind: itemType ?? "content", data: item });
  }
  const requests =
    type === "assistant" || type === "compaction"
      ? requestOf(entry, {
          requestKey: entry.id,
          recordKey: entry.recordKey,
          data: entry.data,
          requestedAt: epochMillis(objectAt(entry.data, "time")?.["created"]) ?? entry.createdAt,
          sessionModel,
          hasContent: built.parts.length > 0,
        })
      : [];
  return {
    message: entryMessage(entry, seq, v2Roles[type] ?? "system", built.parts),
    tools: built.tools,
    requests,
  };
};

const buildLegacyMessage = (
  entry: Entry,
  parts: ReadonlyArray<Entry>,
  seq: number,
  sessionModel: ModelRef | undefined,
  usedKeys: Set<string>,
): MessageBuild => {
  const built: Built = { parts: [], tools: [] };
  const steps: Array<Entry> = [];
  for (const part of parts) {
    const type = stringAt(part.data, "type");
    const text = stringAt(part.data, "text");
    if (type === "text" && text !== undefined) built.parts.push({ type: "text", text });
    else if (type === "reasoning" && text !== undefined)
      built.parts.push({ type: "thinking", text });
    else if (type === "tool") appendTool(built, entry.id, part.data, part.id, usedKeys);
    else if (type === "step-finish") steps.push(part);
    else if (type === "step-start") continue;
    else if (type === "file") {
      const mediaType = stringAt(part.data, "mime");
      const filename = stringAt(part.data, "filename");
      if (mediaType?.startsWith("image/") === true)
        built.parts.push({ type: "image", mediaType, ...storedBlobOf(part.data["url"]) });
      else {
        built.parts.push({
          type: "opaque",
          kind: "file",
          data: defined({ filename, mediaType }),
        });
      }
    } else built.parts.push({ type: "opaque", kind: type ?? "part", data: part.data });
  }
  const role = legacyRoles[stringAt(entry.data, "role") ?? ""] ?? "system";
  const completedAt = epochMillis(objectAt(entry.data, "time")?.["completed"]);
  const requestedAt = epochMillis(objectAt(entry.data, "time")?.["created"]) ?? entry.createdAt;
  const priced = steps.flatMap((step) =>
    requestOf(entry, {
      requestKey: step.id,
      recordKey: step.recordKey,
      data: step.data,
      requestedAt: completedAt ?? requestedAt,
      sessionModel: modelOf(entry.data) ?? sessionModel,
      hasContent: false,
    }),
  );
  const whole = () =>
    requestOf(entry, {
      requestKey: entry.id,
      recordKey: entry.recordKey,
      data: entry.data,
      requestedAt,
      sessionModel,
      hasContent: built.parts.length > 0,
    });
  return {
    message: entryMessage(
      entry,
      seq,
      role,
      built.parts,
      stringAt(entry.data, "parentID", "parent_id"),
    ),
    tools: built.tools,
    requests: role !== "assistant" ? [] : priced.length > 0 ? priced : whole(),
  };
};

const compareEntries = (a: Entry, b: Entry): number =>
  a.seq - b.seq ||
  (a.createdAt ?? 0) - (b.createdAt ?? 0) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const normalize = (
  conversationKey: string,
  records: ReadonlyArray<SourceRecordRow>,
): NormalizedConversation | null => {
  const deduped = new Map<string, Entry>();
  for (const record of records) {
    const entry = entryOf(record);
    if (entry === undefined) continue;
    const key = `${entry.kind === "file_part" ? "part" : entry.kind}:${entry.id}`;
    const previous = deduped.get(key);
    deduped.set(key, previous === undefined ? entry : latestOf(previous, entry));
  }
  const entries = [...deduped.values()];
  const ofKind = (kind: SourceKind): Array<Entry> => entries.filter((entry) => entry.kind === kind);

  const v2Rows = ofKind("session_message");
  const legacyRows = ofKind("message");
  const fileRows = ofKind("file_message");
  const generation = v2Rows.length > 0 ? "v2" : legacyRows.length > 0 ? "legacy" : "file";
  const headers = {
    v2: ofKind("session_v2"),
    legacy: ofKind("session"),
    file: ofKind("file_session"),
  };
  const session = headers[generation][0] ?? headers.v2[0] ?? headers.legacy[0] ?? headers.file[0];
  const sessionModel = sessionModelOf(session);

  const messages: Array<NormalizedMessage> = [];
  const toolExecutions: Array<NormalizedToolExecution> = [];
  const requests: Array<NormalizedRequest> = [];
  const toolKeys = new Set<string>();
  const collect = (build: MessageBuild): void => {
    messages.push(build.message);
    toolExecutions.push(...build.tools);
    requests.push(...build.requests);
  };

  if (generation === "v2") {
    v2Rows
      .sort(compareEntries)
      .forEach((entry, index) => collect(buildV2Message(entry, index, sessionModel, toolKeys)));
  } else {
    const partsByMessage = Map.groupBy(
      [...ofKind("part"), ...ofKind("file_part")],
      (part) => part.messageId,
    );
    const rows = generation === "legacy" ? legacyRows : fileRows;
    rows.sort(compareEntries).forEach((entry, index) => {
      const parts = (partsByMessage.get(entry.id) ?? []).sort(compareEntries);
      collect(buildLegacyMessage(entry, parts, index, sessionModel, toolKeys));
    });
  }

  if (requests.length === 0 && session !== undefined) {
    const rollup = rollupRequestOf(session);
    if (rollup !== undefined) requests.push(rollup);
  }
  if (messages.length === 0 && requests.length === 0) return null;

  const stamps = [
    ...(session?.createdAt === undefined ? [] : [session.createdAt]),
    ...(session === undefined || session.updatedAt === 0 ? [] : [session.updatedAt]),
    ...messages.map((message) => Date.parse(message.createdAt)),
    ...toolExecutions.flatMap((tool) =>
      tool.endedAt === undefined ? [] : [Date.parse(tool.endedAt)],
    ),
    ...requests.map((request) => Date.parse(request.requestedAt)),
  ].filter((stamp) => Number.isFinite(stamp));
  const startedAt = new Date(Math.min(...stamps)).toISOString();
  const endedAt = new Date(Math.max(...stamps)).toISOString();

  const projectPath =
    stringAt(session?.row, "directory", "path") ??
    entries.reduce<string | undefined>(
      (found, entry) => found ?? stringAt(objectAt(entry.data, "path"), "cwd", "root"),
      undefined,
    );
  return defined({
    conversationKey,
    parentConversationKey: stringAt(session?.row, "parent_id", "parentID"),
    title: stringAt(session?.row, "title"),
    projectPath,
    clientVersion: stringAt(session?.row, "version"),
    startedAt,
    endedAt,
    messages,
    toolExecutions,
    requests,
  });
};

// Rows whose data normalize parses are kept with that data as an object rather than escaped JSON text.
const trimmedPayload = (kind: SourceKind, payload: string): string => {
  if (!isSqliteKind(kind) || sessionKinds.has(kind)) return payload;
  const row = parseJsonObject(payload);
  const data = row?.["data"];
  if (row === undefined || !Predicate.isString(data)) return payload;
  const parsed = dataOf(kind, row);
  return parsed === undefined ? payload : JSON.stringify(withJsonField(row, "data", parsed));
};

const trim = (streamId: StreamId, payload: string): string => {
  const kind = kindOfStream(streamId);
  return kind === undefined ? payload : trimmedPayload(kind, payload);
};

export const opencodeNormalizer: Normalizer = {
  id: "opencode",
  parserVersion: 5,
  conversationKeyOf,
  normalize,
  trim,
};
