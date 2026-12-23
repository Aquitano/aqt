import type { SearchHit, SearchQuery, SearchResult } from "@aqt/turnstash-api";
import type { ProviderId, Role } from "@aqt/turnstash-core";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";

import { Db } from "./db/client.ts";
import { messages } from "./db/schema.ts";
import { jsonRows } from "./db/sql.ts";
import { messageConditions, number } from "./filters.ts";

interface SearchRow extends Record<string, unknown> {
  readonly hit_id: string;
  readonly tool: boolean;
  readonly conversation_id: string;
  readonly message_id: string;
  readonly message_key: string;
  readonly seq: number;
  readonly role: Role;
  readonly provider: ProviderId;
  readonly title: string | null;
  readonly project_key: string | null;
  readonly created_at: Date;
  readonly score: number | string;
  readonly context?: SearchHit["context"];
}

interface SnippetRow extends Record<string, unknown> {
  readonly id: string;
  readonly snippet: string;
}

const matches = (field: "text" | "output", query: string) =>
  sql`paradedb.parse_with_field(${field}, ${query}, lenient => true)`;

// The index generates snippets before applying joins and limits. Restrict its second scan to the visible ids.
const snippets = Effect.fn("Search.snippets")(function* (
  field: "text" | "output",
  query: string,
  rows: ReadonlyArray<SearchRow>,
) {
  const ids = rows.filter((row) => row.tool === (field === "output")).map((row) => row.hit_id);
  if (ids.length === 0) return [];
  const db = yield* Db;
  const table = field === "text" ? sql`messages` : sql`tool_executions`;
  return yield* db.execute<SnippetRow>(
    sql`
      select id, paradedb.snippet(${sql.identifier(field)}, max_num_chars => 300) as snippet
      from ${table}
      where id @@@ ${matches(field, query)} and id = any(${sql.param(ids)}::uuid[])`,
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

const hitOf = (row: SearchRow, snippet: string): SearchHit => ({
  conversationId: row.conversation_id,
  messageId: row.message_id,
  messageKey: row.message_key,
  seq: row.seq,
  role: row.role,
  provider: row.provider,
  title: row.title,
  projectKey: row.project_key,
  createdAt: new Date(row.created_at).toISOString(),
  snippet,
  score: number(row.score),
  ...(row.context === undefined ? {} : { context: row.context }),
});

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
    where tool_executions.id @@@ ${matches("output", query.q)} and ${shared ?? sql`true`}`;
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
    select page.*, messages.message_key, messages.seq,
      case when page.tool then 'tool'::message_role else messages.role end as role,
      conversations.provider, conversations.title, conversations.project_key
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
  const hits = page.map((row) => hitOf(row, snippetOf.get(row.hit_id) ?? ""));
  return {
    hits,
    nextCursor: rows.length > limit ? String(offset + limit) : null,
  } satisfies SearchResult;
});
