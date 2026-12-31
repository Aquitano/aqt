import { isDeepStrictEqual } from "node:util";

import type { MessagePart, NormalizedToolExecution } from "@aqt/turnstash-core";
import { and, eq, inArray, or } from "drizzle-orm";
import type { Schema } from "effect";

import { messages, type StoredPart, toolExecutions } from "./db/schema.ts";

/** The parts of a message as they are stored: what its tool executions hold is left out. */
export const storedPartsOf = (tools: ReadonlyArray<NormalizedToolExecution>) => {
  const executions = new Map(tools.map((tool) => [tool.toolKey, tool]));
  return (message: {
    readonly messageKey: string;
    readonly parts: ReadonlyArray<MessagePart>;
  }): ReadonlyArray<StoredPart> =>
    message.parts.map((part) => {
      if (part.type !== "tool_call" && part.type !== "tool_result") return part;
      const tool = executions.get(part.toolKey);
      if (
        part.type === "tool_call" &&
        tool?.messageKey === message.messageKey &&
        isDeepStrictEqual(part.input, tool.input)
      )
        return { type: part.type, toolKey: part.toolKey, name: part.name };
      if (part.type === "tool_result" && part.output === tool?.output)
        return { ...part, output: null };
      return part;
    });
};

export const restoreParts = (
  parts: ReadonlyArray<StoredPart>,
  inputs: ReadonlyMap<string, Schema.Json>,
  compact = false,
): ReadonlyArray<MessagePart> =>
  parts.flatMap((part): ReadonlyArray<MessagePart> => {
    if (compact) {
      if (part.type === "opaque" || part.type === "thinking") return [];
      if (part.type === "tool_call") return [{ ...part, input: null }];
      if (part.type === "tool_result") return [{ ...part, output: null }];
    }
    return [
      part.type !== "tool_call" || "input" in part
        ? part
        : { ...part, input: inputs.get(part.toolKey) ?? null },
    ];
  });

// A result part leaves its output to the tool execution, which belongs to the message that made the call.
export const executionsOf = (
  conversationId: string,
  shown: ReadonlyArray<Pick<typeof messages.$inferSelect, "messageKey" | "parts">>,
) => {
  const resultKeys = shown.flatMap((message) =>
    message.parts.flatMap((part) => (part.type === "tool_result" ? [part.toolKey] : [])),
  );
  return and(
    eq(toolExecutions.conversationId, conversationId),
    or(
      inArray(
        toolExecutions.messageKey,
        shown.map((message) => message.messageKey),
      ),
      inArray(toolExecutions.toolKey, [...new Set(resultKeys)]),
    ),
  );
};
