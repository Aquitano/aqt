import {
  NotFound,
  type ReadItem,
  readLimits,
  type ReadQuery,
  type ReadResult,
  type TextSource,
} from "@aqt/turnstash-api";
import { imageKeyOf, isJsonObject } from "@aqt/turnstash-core";
import { and, asc, desc, eq, gt, inArray, lte, ne, or, type SQL, sql } from "drizzle-orm";
import { Effect, Predicate, type Schema } from "effect";

import { withHeldImages } from "./agent-images.ts";
import { Db, inReadSnapshot } from "./db/client.ts";
import { conversations, messages, toolExecutions } from "./db/schema.ts";
import { messageContent, restoreParts } from "./message-parts.ts";

const defaultItems = 10;
// Long command output would otherwise fill every page.
const itemChars = 2_000;

export interface Passage {
  readonly source: TextSource;
  readonly text: string;
}

const inputText = (input: Schema.Json): string => {
  if (input === null) return "";
  if (Predicate.isString(input)) return input;
  if (!isJsonObject(input)) return JSON.stringify(input);
  return Object.entries(input)
    .map(([key, value]) => `${key}: ${Predicate.isString(value) ? value : JSON.stringify(value)}`)
    .join("\n");
};

const content = {
  messageKey: messages.messageKey,
  seq: messages.seq,
  role: messages.role,
  createdAt: messages.createdAt,
  ...messageContent,
};

export const messageRows = (where: SQL | undefined, order: ReadonlyArray<SQL>, limit: number) =>
  Effect.flatMap(Db, (db) =>
    db
      .select(content)
      .from(messages)
      .where(where)
      .orderBy(...order)
      .limit(limit),
  );
type MessageRow = Effect.Success<ReturnType<typeof messageRows>>[number];

/** What each message says, in reading order: its text, then its calls with their output, then its reasoning. */
export const passagesOf = Effect.fn("Transcript.passages")(function* (
  conversationId: string,
  rows: ReadonlyArray<MessageRow>,
) {
  const db = yield* Db;
  const shown = yield* withHeldImages(rows);
  const keys = rows.map((row) => row.messageKey);
  const tools = Map.groupBy(
    yield* db
      .select()
      .from(toolExecutions)
      .where(
        and(
          eq(toolExecutions.conversationId, conversationId),
          inArray(toolExecutions.messageKey, keys),
        ),
      ),
    (tool) => tool.messageKey,
  );
  return shown.map((row): ReadonlyArray<Passage> => {
    const parts = restoreParts(row, new Map());
    const order = parts.flatMap((part) => (part.type === "tool_call" ? [part.toolKey] : []));
    const calls = (tools.get(row.messageKey) ?? []).toSorted(
      (a, b) => order.indexOf(a.toolKey) - order.indexOf(b.toolKey),
    );
    const said = parts.flatMap((part): ReadonlyArray<Passage> => {
      const source = row.role === "user" ? "user message" : "reply";
      if (part.type === "text") return [{ source, text: part.text }];
      if (part.type === "image")
        return [
          {
            source,
            text: part.sha256 ? `[image ${imageKeyOf(part.sha256)}]` : "[image, not stored]",
          },
        ];
      if (part.type === "tool_result" && part.output !== null)
        return [{ source: "output", text: part.output }];
      return [];
    });
    const done = calls.flatMap((tool): ReadonlyArray<Passage> => [
      { source: "command", text: `${tool.name} ${inputText(tool.input)}` },
      {
        source: tool.status === "error" ? "failed output" : "output",
        text: tool.output ?? "",
      },
    ]);
    const thought = parts.flatMap((part): ReadonlyArray<Passage> =>
      part.type === "thinking" ? [{ source: "reasoning", text: part.text }] : [],
    );
    return [...said, ...done, ...thought].filter((passage) => passage.text.trim() !== "");
  });
});

/** An offset that does not split a surrogate pair. */
export const boundary = (text: string, at: number) =>
  /^[\uDC00-\uDFFF]/.test(text.slice(at, at + 1)) ? at - 1 : at;

export const cut = (text: string, chars: number) =>
  text.length <= chars ? text : `${text.slice(0, boundary(text, Math.floor(chars)))}…`;

/** What `build` returns for the most characters per text whose JSON stays within `maxBytes`. */
export const fitted = <A>(most: number, maxBytes: number, build: (chars: number) => A): A => {
  const fits = (chars: number) => Buffer.byteLength(JSON.stringify(build(chars))) <= maxBytes;
  if (fits(most)) return build(most);
  // A character outside the basic plane takes two units, so every page still moves forward.
  let [low, high] = [2, most];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return build(low);
};

// Messages of Claude Code subagents follow the main thread's in seq, so time tells which one came last.
const latestFirst = [desc(messages.createdAt), desc(messages.seq)];

export const lastReply = Effect.fn("Transcript.lastReply")(function* (id: string) {
  const [reply] = yield* messageRows(
    and(
      eq(messages.conversationId, id),
      eq(messages.role, "assistant"),
      sql`jsonb_path_exists(${messages.parts}, '$[*] ? (@.type == "text")')`,
    ),
    latestFirst,
    1,
  );
  return reply;
});

// Output is shown with its call and only its images are left here, unless the call is missing and the execution names the result's own message.
const shownIn = (id: string) =>
  and(
    eq(messages.conversationId, id),
    ne(messages.role, "system"),
    or(
      ne(messages.role, "tool"),
      ne(messages.text, ""),
      sql`jsonb_path_exists(${messages.parts}, '$[*] ? (@.type == "image")')`,
      sql`${messages.messageKey} in (select message_key from tool_executions where conversation_id = ${id}::uuid)`,
    ),
  );

const page = Effect.fn("Transcript.page")(function* (
  id: string,
  at: number,
  earlier: number,
  later: number,
) {
  const shown = shownIn(id);
  const upTo = yield* messageRows(
    and(shown, lte(messages.seq, at)),
    [desc(messages.seq)],
    earlier + 1,
  );
  const from = yield* messageRows(and(shown, gt(messages.seq, at)), [asc(messages.seq)], later + 1);
  return {
    rows: [...upTo.slice(0, earlier).toReversed(), ...from.slice(0, later)],
    hasPrevious: upTo.length > earlier,
    hasNext: from.length > later,
  };
});

export const readSession = Effect.fn("Transcript.read")(function* (id: string, query: ReadQuery) {
  const db = yield* Db;
  const [session] = yield* db
    .select({ title: conversations.title, project: conversations.projectPath })
    .from(conversations)
    .where(eq(conversations.id, id));
  if (session === undefined) return yield* new NotFound({ entity: "session", id });
  const offset = query.textOffset ?? 0;
  const limit =
    query.textOffset === undefined ? Math.min(query.limit ?? defaultItems, readLimits.items) : 1;
  const [latest] = yield* db
    .select({ seq: messages.seq })
    .from(messages)
    .where(shownIn(id))
    .orderBy(...latestFirst)
    .limit(1);
  const end = latest?.seq ?? 2_147_483_647;
  // What follows a match usually matters more than what led to it.
  const lead = 1 + Math.floor((limit - 1) / 4);
  let found = yield* query.after !== undefined
    ? page(id, query.after, 0, limit)
    : query.before !== undefined
      ? page(id, query.before - 1, limit, 0)
      : query.position !== undefined
        ? page(id, query.position, lead, limit - lead)
        : page(id, end, limit, 0);
  if (found.rows.length === 0)
    found = yield* query.before === undefined
      ? page(id, 2_147_483_647, limit, 0)
      : page(id, -1, 0, limit);
  const { rows, hasPrevious, hasNext } = found;
  const texts = (yield* passagesOf(id, rows)).map((passages) =>
    passages
      .map(({ source, text }) =>
        source === "user message" || source === "reply" ? text : `[${source}] ${text}`,
      )
      .join("\n"),
  );
  const longest = texts.reduce((most, text) => Math.max(most, text.length), 2);
  const most = rows.length === 1 ? longest : Math.min(longest, itemChars);
  // The rendered page adds a line per item, which the JSON's keys outweigh, and a footer.
  return fitted(most, readLimits.bytes - 1_000, (chars): ReadResult => ({
    session: id,
    title: session.title === null ? null : cut(session.title, 200),
    project: session.project === null ? null : cut(session.project, 200),
    items: rows.map((row, index): ReadItem => {
      const text = texts[index] ?? "";
      const start = boundary(text, Math.min(offset, text.length));
      const stop = boundary(text, Math.min(start + chars, text.length));
      return {
        position: row.seq,
        role: row.role,
        at: row.createdAt.toISOString(),
        text: text.slice(start, stop) || "[no text]",
        ...(stop < text.length ? { nextOffset: stop, remaining: text.length - stop } : {}),
      };
    }),
    previous: hasPrevious ? (rows[0]?.seq ?? null) : null,
    next: hasNext ? (rows.at(-1)?.seq ?? null) : null,
  }));
}, inReadSnapshot);
