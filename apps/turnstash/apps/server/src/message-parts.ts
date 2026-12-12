import { isDeepStrictEqual } from "node:util";

import type { MessagePart, NormalizedMessage, NormalizedToolExecution } from "@aqt/turnstash-core";
import { sql } from "drizzle-orm";
import type { Schema } from "effect";

import { messages, type StoredPart } from "./db/schema.ts";

// A single text part can borrow the search column only when no tool input or other part contributed to it.
export const storedPartsOf = (tools: ReadonlyArray<NormalizedToolExecution>) => {
  const executions = new Map(tools.map((tool) => [tool.toolKey, tool]));
  return (message: NormalizedMessage, text: string): ReadonlyArray<StoredPart> => {
    const [only] = message.parts;
    if (
      message.parts.length === 1 &&
      (only?.type === "text" || (only?.type === "thinking" && only.redacted === undefined)) &&
      only.text === text
    )
      return only.type === "text" ? [{ type: "text" }] : [{ type: "thinking" }];
    return message.parts.map((part) => {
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
};

export const messageContent = {
  parts: messages.parts,
  body: sql<
    string | null
  >`case when ${messages.parts} in ('[{"type":"text"}]'::jsonb, '[{"type":"thinking"}]'::jsonb) then ${messages.text} end`,
};

export const restoreParts = (
  row: { readonly parts: ReadonlyArray<StoredPart>; readonly body: string | null },
  inputs: ReadonlyMap<string, Schema.Json>,
  compact = false,
): ReadonlyArray<MessagePart> =>
  row.parts.flatMap((part): ReadonlyArray<MessagePart> => {
    if (compact) {
      if (part.type === "opaque" || part.type === "thinking") return [];
      if (part.type === "tool_call") return [{ ...part, input: null }];
      if (part.type === "tool_result") return [{ ...part, output: null }];
    }
    if (part.type === "tool_call")
      return ["input" in part ? part : { ...part, input: inputs.get(part.toolKey) ?? null }];
    if (part.type === "text" || part.type === "thinking")
      return ["text" in part ? part : { ...part, text: row.body ?? "" }];
    return [part];
  });
