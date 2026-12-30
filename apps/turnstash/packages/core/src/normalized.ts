import { Schema } from "effect";

import { ProviderId } from "./provider.ts";
import { ContentHash, IsoTimestamp, MachineId } from "./records.ts";

export const Role = Schema.Literals(["user", "assistant", "system", "tool"]);
export type Role = typeof Role.Type;

export const TextPart = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
export const ThinkingPart = Schema.Struct({
  type: Schema.Literal("thinking"),
  text: Schema.String,
  redacted: Schema.optionalKey(Schema.Boolean),
});
export const ToolCallPart = Schema.Struct({
  type: Schema.Literal("tool_call"),
  toolKey: Schema.String,
  name: Schema.String,
  input: Schema.Json,
});
export const ToolResultPart = Schema.Struct({
  type: Schema.Literal("tool_result"),
  toolKey: Schema.String,
  output: Schema.NullOr(Schema.String),
  isError: Schema.optionalKey(Schema.Boolean),
});
export const ImagePart = Schema.Struct({
  type: Schema.Literal("image"),
  mediaType: Schema.optionalKey(Schema.String),
  bytes: Schema.optionalKey(Schema.Natural),
  sha256: Schema.optionalKey(ContentHash),
});
export const OpaquePart = Schema.Struct({
  type: Schema.Literal("opaque"),
  kind: Schema.String,
  data: Schema.Json,
});

export const MessagePart = Schema.Union([
  TextPart,
  ThinkingPart,
  ToolCallPart,
  ToolResultPart,
  ImagePart,
  OpaquePart,
]);
export type MessagePart = typeof MessagePart.Type;

export const Usage = Schema.Struct({
  inputTokens: Schema.Natural,
  cacheReadTokens: Schema.Natural,
  cacheWriteTokens: Schema.Natural,
  cacheWrite1hTokens: Schema.Natural,
  outputTokens: Schema.Natural,
  reasoningTokens: Schema.Natural,
});
export type Usage = typeof Usage.Type;

export const emptyUsage: Usage = {
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  reasoningTokens: a.reasoningTokens + b.reasoningTokens,
});

export const UsageBasis = Schema.Literals(["reported", "cumulative_delta", "estimated"]);
export type UsageBasis = typeof UsageBasis.Type;

// "unknown" is a speed the provider named and no catalog prices, so its requests stay unpriced.
export const RequestSpeed = Schema.Literals(["standard", "fast", "ultrafast", "unknown"]);
export type RequestSpeed = typeof RequestSpeed.Type;

export const ToolStatus = Schema.Literals(["ok", "error", "unknown"]);
export type ToolStatus = typeof ToolStatus.Type;

export const NormalizedMessage = Schema.Struct({
  messageKey: Schema.String,
  seq: Schema.Int,
  role: Role,
  parentMessageKey: Schema.optionalKey(Schema.String),
  createdAt: IsoTimestamp,
  parts: Schema.Array(MessagePart),
  text: Schema.String,
});
export type NormalizedMessage = typeof NormalizedMessage.Type;

export const NormalizedToolExecution = Schema.Struct({
  toolKey: Schema.String,
  messageKey: Schema.optionalKey(Schema.String),
  name: Schema.String,
  input: Schema.Json,
  output: Schema.NullOr(Schema.String),
  status: ToolStatus,
  startedAt: Schema.optionalKey(IsoTimestamp),
  endedAt: Schema.optionalKey(IsoTimestamp),
});
export type NormalizedToolExecution = typeof NormalizedToolExecution.Type;

export const NormalizedRequest = Schema.Struct({
  requestKey: Schema.String,
  messageKey: Schema.optionalKey(Schema.String),
  modelRaw: Schema.String,
  routeHint: Schema.optionalKey(Schema.String),
  requestedAt: IsoTimestamp,
  usage: Usage,
  usageBasis: UsageBasis,
  speed: Schema.optionalKey(RequestSpeed),
  sourceRecordKey: Schema.optionalKey(Schema.String),
});
export type NormalizedRequest = typeof NormalizedRequest.Type;

const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

export const WindowMinutes = Schema.Int.check(Schema.isGreaterThan(0));

// An accountKeyOf hash. The pattern keeps an email or a name from ever being stored in its place.
export const AccountKey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/));

// One reading of a plan limit, as the provider reported it at that moment.
export const LimitSample = Schema.Struct({
  windowMinutes: WindowMinutes,
  observedAt: IsoTimestamp,
  usedPercent: Percent,
  resetsAt: IsoTimestamp,
  plan: Schema.optionalKey(Schema.String),
  account: Schema.optionalKey(AccountKey),
});
export type LimitSample = typeof LimitSample.Type;

// Providers recompute a window's reset time on every reading, so one window's resetsAt varies by seconds.
export const limitResetToleranceMs = 10 * 60_000;

export const sameLimitWindow = (a: string, b: string): boolean =>
  Math.abs(Date.parse(a) - Date.parse(b)) < limitResetToleranceMs;

export const LimitHit = Schema.Struct({
  occurredAt: IsoTimestamp,
  windowMinutes: Schema.optionalKey(WindowMinutes),
  message: Schema.String,
});
export type LimitHit = typeof LimitHit.Type;

export const LimitReading = Schema.Struct({ provider: ProviderId, ...LimitSample.fields });
export type LimitReading = typeof LimitReading.Type;

export const LimitBatch = Schema.Struct({
  machineId: MachineId,
  readings: Schema.Array(LimitReading).check(Schema.isMaxLength(50)),
});
export type LimitBatch = typeof LimitBatch.Type;

export const LimitBatchResult = Schema.Struct({ accepted: Schema.Natural });
export type LimitBatchResult = typeof LimitBatchResult.Type;

export const NormalizedConversation = Schema.Struct({
  conversationKey: Schema.String,
  parentConversationKey: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  projectPath: Schema.optionalKey(Schema.String),
  gitBranch: Schema.optionalKey(Schema.String),
  clientVersion: Schema.optionalKey(Schema.String),
  startedAt: IsoTimestamp,
  endedAt: IsoTimestamp,
  messages: Schema.Array(NormalizedMessage),
  toolExecutions: Schema.Array(NormalizedToolExecution),
  requests: Schema.Array(NormalizedRequest),
  limitSamples: Schema.optionalKey(Schema.Array(LimitSample)),
  limitHits: Schema.optionalKey(Schema.Array(LimitHit)),
});
export type NormalizedConversation = typeof NormalizedConversation.Type;

export const textOfParts = (parts: ReadonlyArray<MessagePart>): string =>
  parts
    .flatMap((part) => {
      switch (part.type) {
        case "text":
          return [part.text];
        case "thinking":
          return [part.text];
        case "tool_result":
          return part.output === null ? [] : [part.output];
        case "tool_call":
          return [part.name];
        case "image":
        case "opaque":
          return [];
      }
    })
    .join("\n");
