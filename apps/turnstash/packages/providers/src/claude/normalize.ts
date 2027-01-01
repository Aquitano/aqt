import {
  isJsonArray as isArray,
  isOmittedBlob,
  isoTimestampOf,
  jsonArray as asArray,
  jsonCount as count,
  jsonObject as asObject,
  jsonString as asString,
  type LimitHit,
  parseJsonObject,
  streamPartsOf,
  type MessagePart,
  type NormalizedConversation,
  type NormalizedRequest,
  type Normalizer,
  type RequestSpeed,
  type Role,
  type SourceRecordRow,
  type StreamId,
  type Usage,
  withJsonField,
} from "@aqt/turnstash-core";
import { Option, type Schema } from "effect";

import { defined, imageOf, messageOf, textsOf, toolLog } from "../build.ts";

type Json = Schema.Json;

const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

const timestampOf = (value: Json | undefined, fallback: string): string => {
  const text = asString(value);
  if (text !== undefined && isoPattern.test(text)) return text;
  return isoTimestampOf(text) ?? fallback;
};

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pathOfStream = (streamId: StreamId): string => {
  return streamPartsOf(streamId)?.relativePath ?? streamId;
};

const sessionOfPath = (path: string): string | undefined => {
  const segments = path.split("/");
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const candidate = (segments[index] ?? "").replace(/\.(?:jsonl|meta\.json|json)$/, "");
    if (uuidPattern.test(candidate)) return candidate;
  }
  return undefined;
};

const conversationKeyOf = (streamId: StreamId, payload: string): Option.Option<string> => {
  const sessionId = asString(parseJsonObject(payload)?.["sessionId"]);
  if (sessionId !== undefined) return Option.some(sessionId);
  const fromPath = sessionOfPath(pathOfStream(streamId));
  return fromPath === undefined ? Option.none() : Option.some(fromPath);
};

interface Entry {
  readonly path: string;
  readonly offset: number;
  readonly recordKey: string;
  readonly observedAt: string;
  readonly record: Schema.JsonObject;
}

const orderedEntries = (records: ReadonlyArray<SourceRecordRow>): ReadonlyArray<Entry> =>
  records
    .flatMap((row): ReadonlyArray<Entry> => {
      const record = parseJsonObject(row.payload);
      if (record === undefined) return [];
      const offset = Number.parseInt(row.recordKey, 10);
      return [
        {
          path: pathOfStream(row.streamId),
          offset: Number.isFinite(offset) ? offset : 0,
          recordKey: row.recordKey,
          observedAt: row.observedAt,
          record,
        },
      ];
    })
    .sort((a, b) => (a.path === b.path ? a.offset - b.offset : a.path.localeCompare(b.path)));

interface MessageDraft {
  readonly messageKey: string;
  readonly role: Role;
  readonly path: string;
  readonly createdAt: string;
  readonly parentUuid: string | undefined;
  readonly parts: Array<MessagePart>;
}

interface RequestDraft {
  readonly messageKey: string;
  readonly requestedAt: string;
  model: string | undefined;
  usage: Schema.JsonObject | undefined;
  recordKey: string;
  advisorModel: string | undefined;
  synthetic: boolean;
}

const routeHintOf = (model: string): string | undefined => {
  const bedrock = /^(?:([a-z]+)\.)?anthropic\./.exec(model);
  if (bedrock !== null) return bedrock[1] === undefined ? "bedrock" : `bedrock-${bedrock[1]}`;
  return model.includes("@") ? "vertex" : undefined;
};

const speedOf = (usage: Schema.JsonObject | undefined): RequestSpeed | undefined => {
  const speed = asString(usage?.["speed"]);
  return speed === "standard" || speed === "fast" ? speed : undefined;
};

const usageOf = (usage: Schema.JsonObject): Usage => {
  const split = asObject(usage["cache_creation"]);
  const total = count(usage["cache_creation_input_tokens"]);
  return {
    inputTokens: count(usage["input_tokens"]),
    cacheReadTokens: count(usage["cache_read_input_tokens"]),
    cacheWriteTokens: split === undefined ? total : count(split["ephemeral_5m_input_tokens"]),
    cacheWrite1hTokens: count(split?.["ephemeral_1h_input_tokens"]),
    outputTokens: count(usage["output_tokens"]),
    reasoningTokens: count(asObject(usage["output_tokens_details"])?.["thinking_tokens"]),
  };
};

const requestsOf = (draft: RequestDraft): ReadonlyArray<NormalizedRequest> => {
  if (draft.synthetic || draft.usage === undefined) return [];
  const usage = draft.usage;
  const request = (
    requestKey: string,
    modelRaw: string | undefined = "unknown",
    tokens: Schema.JsonObject = usage,
  ): NormalizedRequest =>
    defined({
      requestKey,
      messageKey: draft.messageKey,
      modelRaw,
      routeHint: routeHintOf(modelRaw),
      requestedAt: draft.requestedAt,
      usage: usageOf(tokens),
      usageBasis: "reported",
      speed: speedOf(usage),
      sourceRecordKey: draft.recordKey,
    });
  const iterations = asArray(usage["iterations"]);
  return [
    request(draft.messageKey, draft.model),
    ...iterations.flatMap((value, index): ReadonlyArray<NormalizedRequest> => {
      const iteration = asObject(value);
      if (iteration === undefined) return [];
      const type = asString(iteration["type"]);
      const advisor = type === "advisor_message";
      if (!advisor && index === iterations.length - 1) return [];
      const model =
        asString(iteration["model"]) ??
        (advisor ? (draft.advisorModel ?? draft.model) : draft.model);
      return [request(`${draft.messageKey}#${index}`, model, iteration)];
    }),
  ];
};

const imagePartOf = (block: Schema.JsonObject): MessagePart => {
  const source = asObject(block["source"]);
  return imageOf(source?.["data"], asString(source?.["media_type"]));
};

const inlinePartOf = (value: Json | undefined): MessagePart | undefined => {
  if (typeof value === "string") return { type: "text", text: value };
  if (!isArray(value) && isOmittedBlob(value) && value.mediaType?.startsWith("image/"))
    return imageOf(value, value.mediaType);
  return undefined;
};

const textOfContent = (content: Json | undefined): string | null => {
  if (typeof content === "string") return content;
  const texts = textsOf(content);
  return texts.length === 0 ? null : texts.join("\n");
};

const titleOf = (text: string): string => {
  const line =
    text
      .split("\n")
      .find((candidate) => candidate.trim().length > 0)
      ?.trim() ?? "";
  return line.length > 120 ? line.slice(0, 120) : line;
};

const limitWindowOf = (text: string): number | undefined => {
  if (/session limit|5-hour limit/i.test(text)) return 300;
  if (/weekly limit/i.test(text)) return 10_080;
  return undefined;
};

// These kinds repeat the same prompt, skill, tool and agent lists in every session and run to many kilobytes. The
// transcript names a long one and the archived record keeps its body. Other kinds, such as a queued message, can
// be the only place the transcript shows their text.
const repeatedAttachmentKinds: ReadonlySet<string> = new Set([
  "prompt_snapshot",
  "skill_listing",
  "instructions",
  "agent_listing_delta",
  "mcp_instructions_delta",
  "deferred_tools_delta",
  "deferred_tools_record",
]);
const shownAttachmentChars = 2048;

// What the user types while Claude works is recorded only as an attachment. One from another agent or from
// Claude Code itself names its origin.
const queuedPromptOf = (record: Schema.JsonObject): Json | undefined => {
  const attachment = asObject(record["attachment"]);
  if (attachment?.["type"] !== "queued_command" || attachment["commandMode"] !== "prompt")
    return undefined;
  const origin = asObject(attachment["origin"])?.["kind"];
  return origin === undefined || origin === "human" ? attachment["prompt"] : undefined;
};

const normalize = (
  conversationKey: string,
  records: ReadonlyArray<SourceRecordRow>,
): NormalizedConversation | null => {
  const messages: Array<MessageDraft> = [];
  const assistants = new Map<string, MessageDraft>();
  const tools = toolLog();
  const groups = new Map<string, RequestDraft>();
  const messageOfUuid = new Map<string, string>();
  const messageOfToolCall = new Map<string, string>();
  const spawnOfPath = new Map<string, string>();
  const seen = new Set<string>();
  let projectPath: string | undefined;
  let gitBranch: string | undefined;
  let clientVersion: string | undefined;
  let aiTitle: string | undefined;
  let customTitle: string | undefined;
  const limitHits: Array<LimitHit> = [];

  for (const entry of orderedEntries(records)) {
    const { record } = entry;
    const uuid = asString(record["uuid"]);
    const fallbackKey = `${entry.path}:${entry.offset}`;
    const dedupeKey = `r:${uuid ?? fallbackKey}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    projectPath = asString(record["relocatedCwd"]) ?? asString(record["cwd"]) ?? projectPath;
    gitBranch = asString(record["gitBranch"]) ?? gitBranch;
    clientVersion = asString(record["version"]) ?? clientVersion;

    const type = asString(record["type"]);
    const createdAt = timestampOf(record["timestamp"], entry.observedAt);
    const parentUuid = asString(record["parentUuid"]);

    if (type === undefined) {
      const toolUseId = asString(record["toolUseId"]);
      if (toolUseId !== undefined && entry.path.endsWith(".meta.json")) {
        spawnOfPath.set(entry.path.replace(/\.meta\.json$/, ".jsonl"), toolUseId);
      }
      continue;
    }

    if (type === "ai-title") {
      aiTitle = asString(record["aiTitle"]) ?? aiTitle;
      continue;
    }
    if (type === "custom-title") {
      customTitle = asString(record["customTitle"]) ?? customTitle;
      continue;
    }

    if (type === "assistant") {
      const message = asObject(record["message"]);
      if (message === undefined) continue;
      // A fork starts with a copy of the original session, which already counts its own requests and limits.
      // /branch marks the copies with forkedFrom, --fork-session only names the session that made each request.
      const requestedBy = asString(record["requestSessionId"]);
      const copied =
        record["forkedFrom"] !== undefined ||
        (requestedBy !== undefined && requestedBy !== conversationKey);
      if (!copied && record["isApiErrorMessage"] === true && record["error"] === "rate_limit") {
        const text = textOfContent(message["content"]) ?? "Usage limit reached";
        limitHits.push(
          defined({ occurredAt: createdAt, message: text, windowMinutes: limitWindowOf(text) }),
        );
      }
      const messageKey = asString(message["id"]) ?? fallbackKey;
      const blockIndex = record["apiBlockIndex"];
      const blockKey = `b:${messageKey}#${typeof blockIndex === "number" ? blockIndex : (uuid ?? fallbackKey)}`;
      if (seen.has(blockKey)) continue;
      seen.add(blockKey);
      if (uuid !== undefined) messageOfUuid.set(uuid, messageKey);

      let draft = assistants.get(messageKey);
      if (draft === undefined) {
        draft = {
          messageKey,
          role: "assistant",
          path: entry.path,
          createdAt,
          parentUuid,
          parts: [],
        };
        assistants.set(messageKey, draft);
        messages.push(draft);
      }

      const content = message["content"];
      const inline = inlinePartOf(content);
      if (inline) draft.parts.push(inline);
      for (const value of asArray(content)) {
        const block = asObject(value);
        if (block === undefined) continue;
        const blockType = asString(block["type"]);
        if (blockType === "text") {
          draft.parts.push(inlinePartOf(block["text"]) ?? { type: "text", text: "" });
        } else if (blockType === "thinking") {
          draft.parts.push({ type: "thinking", text: asString(block["thinking"]) ?? "" });
        } else if (blockType === "tool_use") {
          const toolKey = asString(block["id"]) ?? `${messageKey}:${draft.parts.length}`;
          const name = asString(block["name"]) ?? "unknown";
          const input = block["input"] ?? null;
          draft.parts.push({ type: "tool_call", toolKey, name, input });
          messageOfToolCall.set(toolKey, messageKey);
          if (tools.get(toolKey) === undefined)
            tools.record(toolKey, { messageKey, name, input, startedAt: createdAt });
        } else {
          draft.parts.push({ type: "opaque", kind: blockType ?? "unknown", data: block });
        }
      }

      if (copied) continue;
      const usage = asObject(message["usage"]);
      const model = asString(message["model"]);
      const synthetic = model === "<synthetic>" || record["isApiErrorMessage"] === true;
      const group = groups.get(messageKey);
      if (group === undefined) {
        groups.set(messageKey, {
          messageKey,
          requestedAt: createdAt,
          model,
          usage,
          recordKey: entry.recordKey,
          advisorModel: asString(record["advisorModel"]),
          synthetic,
        });
      } else if (usage !== undefined) {
        group.usage = usage;
        group.model = model ?? group.model;
        group.recordKey = entry.recordKey;
        group.synthetic = synthetic;
        group.advisorModel = asString(record["advisorModel"]) ?? group.advisorModel;
      }
      continue;
    }

    const parts: Array<MessagePart> = [];
    const queued = type === "attachment" ? queuedPromptOf(record) : undefined;
    const said = type === "user" || queued !== undefined;
    let role: Role = said ? "user" : "system";

    if (said) {
      const content = queued ?? asObject(record["message"])?.["content"];
      const inline = inlinePartOf(content);
      if (inline) {
        parts.push(inline);
      } else {
        for (const value of asArray(content)) {
          const block = asObject(value);
          if (block === undefined) continue;
          const blockType = asString(block["type"]);
          if (blockType === "text") {
            parts.push(inlinePartOf(block["text"]) ?? { type: "text", text: "" });
          } else if (blockType === "image") {
            parts.push(imagePartOf(block));
          } else if (blockType === "tool_result") {
            role = "tool";
            const toolKey = asString(block["tool_use_id"]) ?? fallbackKey;
            const result = block["content"];
            const output = textOfContent(result);
            const isError = block["is_error"] === true;
            parts.push({ type: "tool_result", toolKey, output, ...(isError ? { isError } : {}) });
            for (const item of isArray(result) ? result : [result]) {
              const nested = asObject(item);
              if (nested?.["type"] === "image") {
                parts.push(imagePartOf(nested));
              } else {
                const part = inlinePartOf(nested?.["type"] === "text" ? nested["text"] : item);
                if (part?.type === "image") parts.push(part);
              }
            }
            if (tools.get(toolKey) !== undefined)
              tools.record(toolKey, {
                output,
                status: isError ? "error" : "ok",
                endedAt: createdAt,
              });
          } else {
            parts.push({ type: "opaque", kind: blockType ?? "unknown", data: block });
          }
        }
      }
    } else if (type === "attachment") {
      const attachment = asObject(record["attachment"]);
      if (attachment === undefined) continue;
      const kind = asString(attachment["type"]) ?? "unknown";
      // An image that the user named with @ in a prompt.
      const content = asObject(attachment["content"]);
      const image = content?.["type"] === "image" ? asObject(content["file"]) : undefined;
      if (kind === "file" && image !== undefined) {
        role = "user";
        parts.push(imageOf(image["base64"], asString(image["type"])));
      }
      const chars = JSON.stringify(attachment).length;
      parts.push({
        type: "opaque",
        kind: `attachment:${kind}`,
        data:
          repeatedAttachmentKinds.has(kind) && chars > shownAttachmentChars
            ? { omitted: "attachment", chars }
            : attachment,
      });
    } else if (type === "system") {
      const subtype = asString(record["subtype"]);
      const content = asString(record["content"]);
      if (content !== undefined) parts.push({ type: "text", text: content });
      else if (subtype === "compact_boundary" || subtype === "api_error") {
        parts.push({ type: "opaque", kind: `system:${subtype}`, data: record });
      }
    }

    if (parts.length === 0) continue;
    const draft: MessageDraft = {
      messageKey: uuid ?? fallbackKey,
      role,
      path: entry.path,
      createdAt,
      parentUuid,
      parts,
    };
    if (uuid !== undefined) messageOfUuid.set(uuid, draft.messageKey);
    messages.push(draft);
  }

  if (messages.length === 0) return null;

  const normalizedMessages = messages.map((draft, seq) => {
    const parent =
      draft.parentUuid === undefined
        ? messageOfToolCall.get(spawnOfPath.get(draft.path) ?? "")
        : messageOfUuid.get(draft.parentUuid);
    return messageOf({
      messageKey: draft.messageKey,
      seq,
      role: draft.role,
      parentMessageKey: parent === draft.messageKey ? undefined : parent,
      createdAt: draft.createdAt,
      parts: draft.parts,
    });
  });

  const times = messages
    .map((message) => message.createdAt)
    .toSorted((a, b) => Date.parse(a) - Date.parse(b));
  const firstUserText = normalizedMessages.find((message) => message.role === "user")?.text;
  const title =
    customTitle ?? aiTitle ?? (firstUserText === undefined ? undefined : titleOf(firstUserText));

  return defined({
    conversationKey,
    title: title || undefined,
    projectPath,
    gitBranch,
    clientVersion,
    startedAt: times[0] ?? "",
    endedAt: times.at(-1) ?? "",
    messages: normalizedMessages,
    toolExecutions: tools.all(),
    requests: [...groups.values()].flatMap(requestsOf),
    limitHits: limitHits.length === 0 ? undefined : limitHits,
  });
};

const repeatedChars = 1024;

const toolResultTexts = (record: Schema.JsonObject): ReadonlyArray<string> =>
  asArray(asObject(record["message"])?.["content"]).flatMap((value) => {
    const block = asObject(value);
    if (block === undefined || asString(block["type"]) !== "tool_result") return [];
    const text = textOfContent(block["content"]);
    return text === null ? [] : [text];
  });

// Returns the value itself when nothing inside it changed.
const withoutHeldText = (value: Json, isHeld: (text: string) => boolean): Json => {
  if (typeof value === "string")
    return value.length > repeatedChars && isHeld(value)
      ? { omitted: "tool_result", chars: value.length }
      : value;
  if (isArray(value)) {
    const items = value.map((item) => withoutHeldText(item, isHeld));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  const object = asObject(value);
  if (object === undefined) return value;
  const entries = Object.entries(object).map(([key, item]): [string, Json] => [
    key,
    withoutHeldText(item, isHeld),
  ]);
  return entries.some(([key, item]) => item !== object[key]) ? Object.fromEntries(entries) : value;
};

// toolUseResult is the harness's structured copy of a tool result, and loses only the text its own tool_result
// block repeats in full.
const trim = (_streamId: StreamId, payload: string): string => {
  if (payload.length <= repeatedChars || !payload.includes('"toolUseResult"')) return payload;
  const record = parseJsonObject(payload);
  const result = record?.["toolUseResult"];
  if (record === undefined || result === undefined) return payload;
  const texts = toolResultTexts(record);
  const kept = withoutHeldText(result, (value) => texts.some((text) => text.includes(value)));
  return kept === result ? payload : JSON.stringify(withJsonField(record, "toolUseResult", kept));
};

export const claudeNormalizer: Normalizer = {
  id: "claude",
  parserVersion: 7,
  conversationKeyOf,
  normalize,
  trim,
};
