import type { SearchHit, SearchQuery, SearchResult } from "@aqt/turnstash-api";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";

import { Db } from "./db/client.ts";
import { messages } from "./db/schema.ts";
import { jsonRows } from "./db/sql.ts";
import { messageConditions, number } from "./filters.ts";
import { isSearchedOutput } from "./searched-output.ts";

type SearchRow = Omit<SearchHit, "createdAt" | "snippet" | "score"> & {
  readonly hitId: string;
  readonly tool: boolean;
  readonly created_at: Date;
  readonly score: number | string;
};

const matches = (field: "text" | "output", query: string) =>
  sql`paradedb.parse_with_field(${field}, ${query}, lenient => true)`;

// The index generates snippets before applying joins and limits. Restrict its second scan to the visible ids.
const snippets = Effect.fn("Search.snippets")(function* (
  field: "text" | "output",
  query: string,
  rows: ReadonlyArray<SearchRow>,
) {
  const ids = rows.filter((row) => row.tool === (field === "output")).map((row) => row.hitId);
  if (ids.length === 0) return [];
  const db = yield* Db;
  const table = field === "text" ? sql`messages` : sql`tool_executions`;
  return yield* db.execute<{ id: string; snippet: string }>(
    sql`
      select id, paradedb.snippet(${sql.identifier(field)}, max_num_chars => 300) as snippet
      from ${table}
      where ${field === "output" ? sql`${isSearchedOutput(table)} and` : sql``} id @@@ ${matches(field, query)} and id = any(${sql.param(ids)}::uuid[])`,
    "objects",
  );
});

// Seek on (conversation_id, seq) on each side of the match. Sequence numbers can have gaps.
const contextWindow = (count: number) => {
  const neighbors = sql`select m.seq, m.role, m.parts, m.text from messages m where m.conversation_id = page.conversation_id`;
  return jsonRows(sql`
    select nearby.seq, nearby.role, left(excerpt, 500) as text
    from (
      (${neighbors} and m.seq < messages.seq order by m.seq desc limit ${count})
      union all
      (${neighbors} and m.seq > messages.seq order by m.seq asc limit ${count})
    ) nearby
    cross join lateral (
      select string_agg(case part->>'type'
        when 'text' then coalesce(part->>'text', substr(nearby.text, (part->>'at')::int + 1, (part->>'length')::int), nearby.text)
        when 'thinking' then '[thinking]'
        when 'tool_call' then part->>'name'
        when 'tool_result' then '[tool result]'
        when 'image' then '[image]'
      end, E'\\n') as excerpt
      from jsonb_array_elements(nearby.parts) part
    ) preview
    where excerpt is not null order by nearby.seq`);
};

const orders = {
  oldest: sql`created_at asc, score desc, message_id`,
  newest: sql`created_at desc, score desc, message_id`,
  relevance: sql`score desc, created_at desc, message_id`,
};

export const search = Effect.fn("Search.run")(function* (query: SearchQuery) {
  const db = yield* Db;
  const limit = query.limit ?? 50;
  const offset = Number(query.cursor ?? 0);
  const shared = and(
    messageConditions(query),
    query.conversationId === undefined
      ? undefined
      : eq(messages.conversationId, query.conversationId),
  );
  const role = query.role === undefined ? undefined : eq(messages.role, query.role);
  const project =
    query.provider === undefined && query.projectKey === undefined
      ? sql``
      : sql`join conversations on conversations.id = messages.conversation_id`;
  const text = sql`
    select messages.id as hit_id, messages.id as message_id, messages.conversation_id,
           messages.created_at, false as tool, paradedb.score(messages.id) as score
    from messages ${project}
    where messages.id @@@ ${matches("text", query.q)} and ${and(shared, role) ?? sql`true`}`;
  const tools = sql`
    select tool_executions.id as hit_id, messages.id as message_id, messages.conversation_id,
           messages.created_at, true as tool, paradedb.score(tool_executions.id) as score
    from tool_executions join messages on messages.conversation_id = tool_executions.conversation_id
      and messages.message_key = tool_executions.message_key
    ${project}
    where ${isSearchedOutput(sql`tool_executions`)} and tool_executions.id @@@ ${matches("output", query.q)} and ${shared ?? sql`true`}`;
  const includeTools = query.role === undefined || query.role === "tool";
  const order = orders[query.order ?? "relevance"];
  // Each message has just one text hit. Only tool hits can move it up after the two rankings merge.
  const textPage =
    query.group === "session" ? text : sql`(${text} order by ${order} limit ${offset + limit + 1})`;
  const candidates = includeTools ? sql`${textPage} union all ${tools}` : text;
  // Rank before pagination so a message matching in several calls cannot appear again on the next page.
  const key = query.group === "session" ? sql`conversation_id` : sql`message_id`;
  const ranked =
    includeTools || query.group === "session"
      ? sql`select distinct on (${key}) * from (${candidates}) hits order by ${key}, ${order}, tool, hit_id`
      : candidates;
  const rows = yield* db.execute<SearchRow>(
    sql`
    with ranked as (${ranked}), page as (
      select * from ranked order by ${order} limit ${limit + 1} offset ${offset}
    )
    select page.hit_id as "hitId", page.tool, page.created_at, page.score,
      page.conversation_id as "conversationId", page.message_id as "messageId",
      messages.message_key as "messageKey", messages.seq,
      case when page.tool then 'tool'::message_role else messages.role end as role,
      conversations.provider, conversations.title, conversations.project_key as "projectKey"
      ${query.context === undefined ? sql`` : sql`, ${contextWindow(query.context)} as context`}
    from page join messages on messages.id = page.message_id
    join conversations on conversations.id = page.conversation_id
    order by ${order}`,
    "objects",
  );
  const page = rows.slice(0, limit);
  const excerpts = yield* Effect.all(
    [snippets("text", query.q, page), snippets("output", query.q, page)],
    { concurrency: 2 },
  );
  const snippetOf = new Map(excerpts.flat().map((row) => [row.id, row.snippet]));
  return {
    hits: page.map(({ hitId, tool: _tool, created_at, score, ...hit }) => ({
      ...hit,
      createdAt: new Date(created_at).toISOString(),
      snippet: snippetOf.get(hitId) ?? "",
      score: number(score),
    })),
    nextCursor: rows.length > limit ? String(offset + limit) : null,
  } satisfies SearchResult;
});
