import {
  isJsonObject as isObject,
  isoTimestampOf as isoOf,
  jsonArray,
  jsonCount,
  jsonString as stringOf,
  parseJsonObject,
  streamPartsOf,
  textOfParts,
  type MessagePart,
  type NormalizedConversation,
  type NormalizedRequest,
  type Normalizer,
  type SourceRecordRow,
  type StreamId,
  type Usage,
} from "@aqt/turnstash-core";
import { Option, type Schema } from "effect";

import { defined, imageOf, messageOf, toolLog, uniqueBy } from "../build.ts";

const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only the header line carries the session id, so every other line has to reach the same key
// from the file name alone: the uuid suffix Pi writes, else the path the transcript sits at.
const conversationKeyFromPath = (pathLike: string): string => {
  const segments = pathLike
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment !== "");
  const fileName = segments.at(-1) ?? "";
  const base = fileName.endsWith(".jsonl") ? fileName.slice(0, -".jsonl".length) : fileName;
  const suffix = base.slice(base.lastIndexOf("_") + 1);
  return sessionIdPattern.test(suffix) ? suffix.toLowerCase() : segments.slice(-2).join("/");
};

const relativePathOf = (streamId: string): string => {
  return streamPartsOf(streamId)?.relativePath ?? streamId;
};

const conversationKeyOf = (streamId: StreamId, payload: string): Option.Option<string> => {
  if (payload.trim() === "") return Option.none();
  const key = conversationKeyFromPath(relativePathOf(streamId));
  return key === "" ? Option.none() : Option.some(key);
};

interface Entry {
  readonly streamId: string;
  readonly recordKey: string;
  readonly offset: number;
  readonly observedAt: string;
  readonly type: string;
  readonly id: string | undefined;
  readonly parentId: string | undefined;
  readonly timestamp: string | undefined;
  readonly value: Schema.JsonObject;
}

const readEntry = (row: SourceRecordRow): ReadonlyArray<Entry> => {
  const value = parseJsonObject(row.payload);
  const type = stringOf(value?.["type"]);
  if (value === undefined || type === undefined) return [];
  const message = value["message"];
  const offset = Number(row.recordKey);
  return [
    {
      streamId: row.streamId,
      recordKey: row.recordKey,
      offset: Number.isFinite(offset) ? offset : 0,
      observedAt: row.observedAt,
      type,
      id: stringOf(value["id"]),
      parentId: stringOf(value["parentId"]),
      timestamp:
        isoOf(value["timestamp"]) ?? isoOf(isObject(message) ? message["timestamp"] : undefined),
      value,
    },
  ];
};

const orderedEntries = (records: ReadonlyArray<SourceRecordRow>): ReadonlyArray<Entry> =>
  uniqueBy(
    records
      .flatMap(readEntry)
      .toSorted((a, b) => a.offset - b.offset || a.streamId.localeCompare(b.streamId)),
    (entry) => entry.id ?? `offset:${entry.offset}`,
  );

const partsOfItem = (value: Schema.Json): ReadonlyArray<MessagePart> => {
  if (!isObject(value)) return [];
  const kind = stringOf(value["type"]);
  switch (kind) {
    case "text": {
      const text = stringOf(value["text"]);
      return text === undefined ? [] : [{ type: "text", text }];
    }
    case "thinking": {
      const text = stringOf(value["thinking"]);
      return text === undefined ? [] : [{ type: "thinking", text }];
    }
    case "toolCall": {
      const toolKey = stringOf(value["id"]);
      const name = stringOf(value["name"]);
      return toolKey === undefined || name === undefined
        ? []
        : [{ type: "tool_call", toolKey, name, input: value["arguments"] ?? null }];
    }
    case "image":
      return [imageOf(value["data"], stringOf(value["mimeType"]))];
    default:
      return kind === undefined ? [] : [{ type: "opaque", kind, data: value }];
  }
};

const partsOfContent = (content: Schema.Json | undefined): ReadonlyArray<MessagePart> => {
  if (typeof content === "string") return content === "" ? [] : [{ type: "text", text: content }];
  return jsonArray(content).flatMap(partsOfItem);
};

const partsOfCustom = (entry: Entry): ReadonlyArray<MessagePart> => {
  const kind = stringOf(entry.value["customType"]) ?? entry.type;
  const content = stringOf(entry.value["content"]);
  const data = entry.value["data"] ?? entry.value["details"];
  const parts: Array<MessagePart> = [];
  if (content !== undefined) parts.push({ type: "text", text: content });
  if (data !== undefined) parts.push({ type: "opaque", kind, data });
  return parts;
};

// Pi copies Anthropic's cache_creation_input_tokens into cacheWrite, so it already holds the
// one-hour writes that cacheWrite1h repeats.
const usageOf = (usage: Schema.JsonObject): Usage => {
  const oneHourWrites = jsonCount(usage["cacheWrite1h"]);
  return {
    inputTokens: jsonCount(usage["input"]),
    cacheReadTokens: jsonCount(usage["cacheRead"]),
    cacheWriteTokens: Math.max(0, jsonCount(usage["cacheWrite"]) - oneHourWrites),
    cacheWrite1hTokens: oneHourWrites,
    outputTokens: jsonCount(usage["output"]),
    reasoningTokens: jsonCount(usage["reasoning"]),
  };
};

// Aborted and errored turns still carry a usage block, all zeros; that is not a billable request.
const isBillable = (usage: Usage): boolean =>
  usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.cacheWrite1hTokens >
    0 || usage.outputTokens > 0;

const qualifiedModel = (model: string, provider: string | undefined): string =>
  model.includes("/") || provider === undefined ? model : `${provider}/${model}`;

interface MessageDraft {
  readonly messageKey: string;
  readonly role: "user" | "assistant" | "system";
  readonly parentId: string | undefined;
  readonly createdAt: string;
  readonly parts: ReadonlyArray<MessagePart>;
}

const normalize = (
  conversationKey: string,
  records: ReadonlyArray<SourceRecordRow>,
): NormalizedConversation | null => {
  const entries = orderedEntries(records);
  if (entries.length === 0) return null;

  const session = entries.find((entry) => entry.type === "session");
  const drafts: Array<MessageDraft> = [];
  const tools = toolLog();
  const requests: Array<NormalizedRequest> = [];
  const requestKeys = new Set<string>();
  let title: string | undefined;
  let sessionModel: string | undefined;

  for (const entry of entries) {
    const messageKey = entry.id ?? `offset:${entry.offset}`;
    const createdAt = entry.timestamp ?? session?.timestamp ?? entry.observedAt;

    if (entry.type === "session_info") {
      title = stringOf(entry.value["name"]) ?? title;
      continue;
    }
    if (entry.type === "model_change") {
      const modelId = stringOf(entry.value["modelId"]);
      if (modelId !== undefined)
        sessionModel = qualifiedModel(modelId, stringOf(entry.value["provider"]));
      continue;
    }
    if (entry.type === "custom" || entry.type === "custom_message") {
      const parts = partsOfCustom(entry);
      if (parts.length > 0) {
        drafts.push({ messageKey, role: "system", parentId: entry.parentId, createdAt, parts });
      }
      continue;
    }
    if (entry.type !== "message") continue;

    const message = entry.value["message"];
    if (!isObject(message)) continue;
    const role = stringOf(message["role"]);

    if (role === "toolResult") {
      const toolKey = stringOf(message["toolCallId"]);
      if (toolKey === undefined) continue;
      tools.record(toolKey, {
        name: stringOf(message["toolName"]),
        output: textOfParts(partsOfContent(message["content"])),
        status: message["isError"] === true ? "error" : "ok",
        endedAt: createdAt,
      });
      continue;
    }
    if (role !== "user" && role !== "assistant" && role !== "system") continue;

    const parts = partsOfContent(message["content"]);
    drafts.push({ messageKey, role, parentId: entry.parentId, createdAt, parts });

    for (const part of parts) {
      if (part.type !== "tool_call") continue;
      const { toolKey, name, input } = part;
      tools.record(toolKey, { messageKey, name, input, startedAt: createdAt });
    }

    const usageValue = message["usage"];
    if (role !== "assistant" || !isObject(usageValue)) continue;
    const usage = usageOf(usageValue);
    if (!isBillable(usage)) continue;
    const provider = stringOf(message["provider"]);
    const model = stringOf(message["model"]);
    const candidate = stringOf(message["responseId"]) ?? messageKey;
    const requestKey = requestKeys.has(candidate) ? `${candidate}:${entry.offset}` : candidate;
    requestKeys.add(requestKey);
    requests.push(
      defined({
        requestKey,
        messageKey,
        modelRaw:
          model === undefined ? (sessionModel ?? "unknown") : qualifiedModel(model, provider),
        routeHint: provider,
        requestedAt: createdAt,
        usage,
        usageBasis: "reported",
        sourceRecordKey: entry.recordKey,
      }),
    );
  }

  const draftKeys = new Set(drafts.map((draft) => draft.messageKey));
  const messages = drafts.map(({ parentId, ...draft }, seq) =>
    messageOf({
      ...draft,
      seq,
      parentMessageKey: parentId !== undefined && draftKeys.has(parentId) ? parentId : undefined,
    }),
  );
  const toolExecutions = tools.all();
  if (messages.length === 0 && toolExecutions.length === 0) return null;

  const stamps = entries
    .flatMap((entry) => (entry.timestamp === undefined ? [] : [entry.timestamp]))
    .sort();
  const fallback = isoOf(entries[0]?.observedAt) ?? new Date(0).toISOString();
  const startedAt = session?.timestamp ?? stamps[0] ?? fallback;
  const endedAt = stamps.at(-1) ?? startedAt;
  const parentSession = stringOf(session?.value["parentSession"]);

  return defined({
    conversationKey,
    parentConversationKey:
      parentSession === undefined ? undefined : conversationKeyFromPath(parentSession),
    title,
    projectPath: stringOf(session?.value["cwd"]),
    startedAt,
    endedAt,
    messages,
    toolExecutions,
    requests,
  });
};

export const piNormalizer: Normalizer = {
  id: "pi",
  parserVersion: 3,
  conversationKeyOf,
  normalize,
};
