import { isDeepStrictEqual } from "node:util";

import type { MessagePart, NormalizedMessage, NormalizedToolExecution } from "@aqt/turnstash-core";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { Schema } from "effect";

import { messages, type StoredPart, toolExecutions } from "./db/schema.ts";

type TextPart = Extract<MessagePart, { type: "text" | "thinking" }>;

// Naming a span costs about 30 bytes, so borrowing shorter text would save next to nothing.
const minBorrowedChars = 64;

// Postgres counts code points and JavaScript counts UTF-16 units.
const unitsAt = (text: string, unit: number) => ((text.codePointAt(unit) ?? 0) > 0xffff ? 2 : 1);
const codePointsIn = (text: string) => {
  let points = 0;
  for (let unit = 0; unit < text.length; points++) unit += unitsAt(text, unit);
  return points;
};

// messages.text repeats the text of a message's text and thinking parts, in order. A part that is all of it
// stores nothing, any other names where its text starts, and one that is short or not found keeps its copy.
// Readers fetch the search text up to the last borrowed part, so a part also keeps its copy when borrowing
// would make them fetch more unborrowed text, such as tool output, than the part is long.
const borrowFrom = (text: string) => {
  let borrowedTo = 0;
  let searched = 0;
  let at = 0;
  return (part: TextPart): StoredPart => {
    const { text: own, ...rest } = part;
    if (own === text) return rest;
    if (own.length < minBorrowedChars) return part;
    const start = text.indexOf(own, searched);
    if (start === -1) return part;
    searched = start + own.length;
    if (start - borrowedTo > own.length) return part;
    const span = {
      at: at + codePointsIn(text.slice(borrowedTo, start)),
      length: codePointsIn(own),
    };
    borrowedTo = searched;
    at = span.at + span.length;
    return { ...rest, ...span };
  };
};

export const storedPartsOf = (tools: ReadonlyArray<NormalizedToolExecution>) => {
  const executions = new Map(tools.map((tool) => [tool.toolKey, tool]));
  return (message: NormalizedMessage, text: string): ReadonlyArray<StoredPart> => {
    const borrow = borrowFrom(text);
    return message.parts.map((part) => {
      if (part.type === "text" || part.type === "thinking") return borrow(part);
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
  // Search text can end with large tool inputs that no part needs to display.
  body: sql<string | null>`case
    when jsonb_path_exists(${messages.parts},
      '$[*] ? ((@.type == "text" || @.type == "thinking") && !exists(@.text) && !exists(@.at))')
      then ${messages.text}
    when jsonb_path_exists(${messages.parts}, '$[*].at')
      then left(${messages.text}, (select max((p->>'at')::int + (p->>'length')::int)
        from jsonb_array_elements(${messages.parts}) p))
    end`,
};

/** Restores text and thinking parts in message order, counting surrogate pairs only once. */
export const partTextOf = (body: string | null) => {
  const text = body ?? "";
  let point = 0;
  let unit = 0;
  const offset = (end: number) => {
    for (; point < end; point++) unit += unitsAt(text, unit);
    return unit;
  };
  return (part: Extract<StoredPart, { type: TextPart["type"] }>): string => {
    if ("text" in part) return part.text;
    if (!("at" in part)) return text;
    return text.slice(offset(part.at), offset(part.at + part.length));
  };
};

export const restoreParts = (
  row: { readonly parts: ReadonlyArray<StoredPart>; readonly body: string | null },
  inputs: ReadonlyMap<string, Schema.Json>,
  compact = false,
): ReadonlyArray<MessagePart> => {
  const textOf = partTextOf(row.body);
  return row.parts.flatMap((part): ReadonlyArray<MessagePart> => {
    if (compact) {
      if (part.type === "opaque" || part.type === "thinking") return [];
      if (part.type === "tool_call") return [{ ...part, input: null }];
      if (part.type === "tool_result") return [{ ...part, output: null }];
    }
    if (part.type === "tool_call")
      return ["input" in part ? part : { ...part, input: inputs.get(part.toolKey) ?? null }];
    if (part.type === "text") return [{ type: part.type, text: textOf(part) }];
    if (part.type === "thinking")
      return [
        {
          type: part.type,
          text: textOf(part),
          ...(part.redacted === undefined ? {} : { redacted: part.redacted }),
        },
      ];
    return [part];
  });
};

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
