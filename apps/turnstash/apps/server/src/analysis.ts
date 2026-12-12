import {
  Analysis,
  type CacheBreak,
  type CacheBreakReport,
  type StatsFilter,
  type TurnView,
} from "@aqt/turnstash-api";
import { and, asc, count, eq, gte, lt, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { Db } from "./db/client.ts";
import {
  conversationTurns,
  conversations,
  messages,
  modelRequests,
  valuations,
} from "./db/schema.ts";
import { jsonRows } from "./db/sql.ts";
import { activeCost, activeValuation, dateWindow, number, requestConditions } from "./filters.ts";

// Every request in the filter lands in exactly one bucket: its turn, or "unattributed" when it has no turn.
const turnCosts = (filter: StatsFilter) => sql`
  SELECT ${modelRequests.conversationId} AS conversation_id, ${modelRequests.turnIndex} AS turn_index,
    ${activeCost} AS cost_usd, count(*) AS requests,
    count(*) FILTER (WHERE ${valuations.costUsd} IS NULL) AS unpriced,
    coalesce(sum(${modelRequests.inputTokens}), 0) AS input_tokens,
    coalesce(sum(${modelRequests.cacheReadTokens}), 0) AS cache_read_tokens
  FROM ${modelRequests}
  ${filter.projectKey === undefined ? sql`` : sql`JOIN ${conversations} ON ${conversations.id} = ${modelRequests.conversationId}`}
  LEFT JOIN ${valuations} ON ${activeValuation}
  WHERE ${requestConditions(filter) ?? sql`true`}
  GROUP BY ${modelRequests.conversationId}, ${modelRequests.turnIndex}`;

type AllocationColumn = "tools" | "commands" | "skills" | "mcp_servers";

// A cheap tool can lead by turn count without appearing in the cost ranking.
const allocation = (column: AllocationColumn) =>
  jsonRows(sql`
  WITH usage AS (
    SELECT name, count(*) AS turns, sum(cost_usd / cardinality(${sql.identifier(column)})) AS "estimatedCostUsd"
    FROM facts CROSS JOIN unnest(${sql.identifier(column)}) AS name
    GROUP BY name
  )
  (SELECT * FROM usage ORDER BY "estimatedCostUsd" DESC, name LIMIT 60)
  UNION
  (SELECT * FROM usage ORDER BY turns DESC, name LIMIT 1)
  ORDER BY "estimatedCostUsd" DESC, name`);

// A rewrite this small is ordinary growth at the end of a conversation's cached prefix.
const minimumRewriteTokens = 20_000;
const cacheBreakRowLimit = 40;
const lookbackMs = 86_400_000;

// A request that rewrites most of what the previous request of its conversation had cached. Only its cost to
// write counts, because reading the same tokens would have cost about a tenth of it. The earlier day stays in
// the scan so the first request of the period still has a predecessor.
const cacheBreakRows = (filter: StatsFilter) => {
  const from = dateWindow(filter).from;
  const scanned =
    from === null
      ? filter
      : { ...filter, from: new Date(from.getTime() - lookbackMs).toISOString() };
  const written = sql`(${modelRequests.cacheWriteTokens} + ${modelRequests.cacheWrite1hTokens})`;
  const cached = sql`(${modelRequests.cacheReadTokens} + ${written})`;
  return sql`
    WITH ordered AS (
      SELECT ${modelRequests.id} AS id, ${modelRequests.conversationId} AS conversation_id,
        ${modelRequests.messageKey} AS message_key, ${modelRequests.provider} AS provider,
        ${modelRequests.modelId} AS model_id, ${modelRequests.requestedAt} AS requested_at,
        ${modelRequests.cacheReadTokens} AS cache_read_tokens, ${written} AS written,
        lag(CASE WHEN ${modelRequests.cacheWrite1hTokens} > 0 AND ${modelRequests.cacheWriteTokens} = 0 THEN 60
          WHEN ${modelRequests.cacheReadTokens} = 0 AND ${modelRequests.cacheWrite1hTokens} = 0 THEN 5 ELSE NULL END) OVER turn AS previous_lifetime,
        lag(${modelRequests.requestedAt}) OVER turn AS previous_at,
        lag(${cached}) OVER turn AS previous_cached
      FROM ${modelRequests}
      ${filter.projectKey === undefined ? sql`` : sql`JOIN ${conversations} ON ${conversations.id} = ${modelRequests.conversationId}`}
      WHERE ${requestConditions(scanned) ?? sql`true`}
      WINDOW turn AS (PARTITION BY ${modelRequests.conversationId} ORDER BY ${modelRequests.requestedAt}, ${modelRequests.id})
    )
    SELECT o.id, o.conversation_id, ${conversations.title} AS title, o.message_key, o.provider, o.model_id,
      o.requested_at, o.cache_read_tokens, o.written,
      extract(epoch FROM o.requested_at - o.previous_at) / 60 AS idle_minutes,
      CASE WHEN o.requested_at - o.previous_at <= interval '5 minutes' THEN true
        WHEN o.requested_at - o.previous_at > interval '60 minutes' THEN false
        ELSE extract(epoch FROM o.requested_at - o.previous_at) / 60 <= o.previous_lifetime END AS within_lifetime,
      coalesce((${valuations.breakdown} ->> 'cacheWriteUsd')::numeric, 0) + coalesce((${valuations.breakdown} ->> 'cacheWrite1hUsd')::numeric, 0) AS rewrite_cost
    FROM ordered AS o
    JOIN ${conversations} ON ${conversations.id} = o.conversation_id
    LEFT JOIN ${valuations} ON ${valuations.requestId} = o.id AND ${valuations.active}
    WHERE o.written >= ${minimumRewriteTokens}
      AND o.cache_read_tokens < o.written * 0.1
      AND o.written >= o.previous_cached * 0.5
      AND o.previous_cached >= ${minimumRewriteTokens}
      ${from === null ? sql`` : sql`AND o.requested_at >= ${from.toISOString()}::timestamptz`}`;
};

type CacheBreakRaw = {
  readonly id: string;
  readonly conversation_id: string;
  readonly title: string | null;
  readonly message_key: string | null;
  readonly provider: CacheBreak["provider"];
  readonly model_id: string;
  readonly requested_at: Date | string;
  readonly cache_read_tokens: number;
  readonly written: number;
  readonly idle_minutes: string | number;
  readonly within_lifetime: boolean | null;
  readonly rewrite_cost: string | number;
};

export const cacheBreaks = Effect.fn("Analysis.cacheBreaks")(function* (filter: StatsFilter) {
  const db = yield* Db;
  const rows = yield* db.execute<
    CacheBreakRaw & {
      readonly breaks: number;
      readonly alive: number;
      readonly unknown_lifetime: number;
      readonly total_cost: string;
      readonly total_written: string;
    }
  >(
    sql`
    WITH matches AS (${cacheBreakRows(filter)})
    SELECT *, count(*) OVER () AS breaks,
      count(*) FILTER (WHERE within_lifetime) OVER () AS alive,
      count(*) FILTER (WHERE within_lifetime IS NULL) OVER () AS unknown_lifetime,
      sum(rewrite_cost) OVER () AS total_cost, sum(written) OVER () AS total_written
    FROM matches ORDER BY rewrite_cost DESC, requested_at, id LIMIT ${cacheBreakRowLimit}`,
    "objects",
  );
  const [totals] = rows;
  const report: CacheBreakReport = {
    breaks: number(totals?.breaks),
    withinLifetime: number(totals?.alive),
    unknownLifetime: number(totals?.unknown_lifetime),
    rewriteCostUsd: number(totals?.total_cost),
    writtenTokens: number(totals?.total_written),
    rows: rows.map((row): CacheBreak => ({
      requestId: row.id,
      conversationId: row.conversation_id,
      conversationTitle: row.title,
      messageKey: row.message_key,
      provider: row.provider,
      modelId: row.model_id,
      requestedAt: new Date(row.requested_at).toISOString(),
      idleMinutes: number(row.idle_minutes),
      withinLifetime: row.within_lifetime,
      cacheWriteTokens: number(row.written),
      cacheReadTokens: number(row.cache_read_tokens),
      rewriteCostUsd: number(row.rewrite_cost),
    })),
  };
  return report;
});

const byCategory = jsonRows(sql`
  SELECT category, count(*) AS turns, count(*) FILTER (WHERE edits > 0) AS "editTurns",
    percentile_disc(0.5) WITHIN GROUP (ORDER BY requests) AS "medianRequests",
    sum(retries) AS retries, sum(cost_usd) AS "costUsd"
  FROM facts GROUP BY category ORDER BY "costUsd" DESC, category`);

const byModel = jsonRows(sql`
  SELECT model_id AS "modelId", count(*) AS turns, count(*) FILTER (WHERE edits > 0) AS "editTurns",
    sum(retries) AS retries, sum(requests) AS requests, sum(cost_usd) AS "costUsd",
    count(*) FILTER (WHERE 'rg' = ANY(commands)) AS "rgTurns",
    count(*) FILTER (WHERE 'grep' = ANY(commands)) AS "grepTurns",
    sum(cache_read_tokens)::float8 / nullif(sum(input_tokens + cache_read_tokens), 0) AS "cacheHitRate"
  FROM facts GROUP BY model_id ORDER BY "costUsd" DESC, model_id`);

const byTaskModel = (filter: StatsFilter) => {
  const { from, to } = dateWindow(filter);
  const outside = or(
    from === null ? undefined : lt(modelRequests.requestedAt, from),
    to === null ? undefined : gte(modelRequests.requestedAt, to),
  );
  // Window totals include every matching request. Comparing cost per turn requires the whole turn.
  // Limit the check to these conversations so Postgres can use the conversation index on short windows.
  return jsonRows(sql`
  SELECT category, model_id AS "modelId", count(*) AS turns, sum(requests) AS requests,
    sum(unpriced) AS "unpricedRequests", sum(cost_usd) AS "costUsd"
  FROM facts f
  ${
    outside === undefined
      ? sql``
      : sql`WHERE NOT EXISTS (
    SELECT 1 FROM ${modelRequests}
    WHERE ${modelRequests.conversationId} = f.conversation_id AND ${modelRequests.turnIndex} = f.turn_index
      AND ${modelRequests.conversationId} = ANY(ARRAY(SELECT DISTINCT conversation_id FROM facts))
      AND ${outside}
  )`
  }
  GROUP BY category, model_id ORDER BY "costUsd" DESC, category, model_id`);
};

const reviewTurns = jsonRows(sql`
  WITH examples AS (
    (SELECT conversation_id, turn_index FROM facts WHERE retries > 0 ORDER BY retries DESC, requests DESC, conversation_id, turn_index LIMIT 1)
    UNION
    (SELECT DISTINCT ON (category) conversation_id, turn_index FROM facts
      WHERE requests >= 10 ORDER BY category, requests DESC, cost_usd DESC, conversation_id, turn_index)
    UNION
    (SELECT conversation_id, turn_index FROM facts WHERE cost_usd > 0 ORDER BY cost_usd DESC, requests DESC, conversation_id, turn_index LIMIT 1)
  )
  SELECT f.conversation_id AS "conversationId", c.title, c.project_key AS "projectKey",
    m.message_key AS "messageKey", f.first_seq AS "firstSeq", f.category, f.model_id AS "modelId",
    f.retries, f.requests, f.cost_usd AS "costUsd"
  FROM examples JOIN facts f USING (conversation_id, turn_index)
  JOIN ${conversations} c ON c.id = f.conversation_id
  LEFT JOIN ${messages} m ON m.conversation_id = f.conversation_id AND m.seq = f.first_seq
  ORDER BY f.cost_usd DESC, f.conversation_id, f.turn_index`);

const decodeAnalysis = Schema.decodeUnknownEffect(Analysis);

export const computeAnalysis = Effect.fn("Analysis.compute")(function* (filter: StatsFilter) {
  const db = yield* Db;
  const [report] = yield* db.execute(
    sql`
    WITH costs AS MATERIALIZED (${turnCosts(filter)}), facts AS MATERIALIZED (
      SELECT costs.*, t.first_seq, t.category, coalesce(t.primary_model_id, 'unknown') AS model_id,
        t.edits, t.retries, t.tools, t.commands, t.skills, t.mcp_servers
      FROM costs JOIN ${conversationTurns} t USING (conversation_id, turn_index)
    )
    SELECT ${byCategory} AS "byCategory", ${byModel} AS "byModel",
      ${byTaskModel(filter)} AS "byTaskModel", ${reviewTurns} AS "reviewTurns",
      ${allocation("tools")} AS "byTool", ${allocation("commands")} AS "byCommand",
      ${allocation("skills")} AS "bySkill", ${allocation("mcp_servers")} AS "byMcpServer",
      coalesce(sum(cost_usd) FILTER (WHERE turn_index IS NOT NULL), 0)::float8 AS "attributedCostUsd",
      coalesce(sum(cost_usd) FILTER (WHERE turn_index IS NULL), 0)::float8 AS "unattributedCostUsd"
    FROM costs`,
    "objects",
  );
  return yield* decodeAnalysis(report).pipe(Effect.orDie);
});

export const conversationTurnViews = Effect.fn("Analysis.turns")(function* (
  conversationId: string,
) {
  const db = yield* Db;
  const costs = db
    .select({
      turnIndex: modelRequests.turnIndex,
      requests: count().as("requests"),
      costUsd: activeCost.as("cost_usd"),
    })
    .from(modelRequests)
    .leftJoin(valuations, activeValuation)
    .where(eq(modelRequests.conversationId, conversationId))
    .groupBy(modelRequests.turnIndex)
    .as("costs");
  const rows = yield* db
    .select({
      turn: conversationTurns,
      requests: costs.requests,
      costUsd: costs.costUsd,
      messageKey: messages.messageKey,
    })
    .from(conversationTurns)
    .leftJoin(costs, eq(costs.turnIndex, conversationTurns.turnIndex))
    .leftJoin(
      messages,
      and(
        eq(messages.conversationId, conversationTurns.conversationId),
        eq(messages.seq, conversationTurns.firstSeq),
      ),
    )
    .where(eq(conversationTurns.conversationId, conversationId))
    .orderBy(asc(conversationTurns.turnIndex));
  return rows.map(({ turn, requests, costUsd, messageKey }): TurnView => ({
    turnIndex: turn.turnIndex,
    messageKey,
    startedAt: turn.startedAt.toISOString(),
    userExcerpt: turn.userExcerpt,
    category: turn.category,
    skill: turn.skill,
    primaryModelId: turn.primaryModelId,
    tools: turn.tools,
    commands: turn.commands,
    edits: turn.edits,
    retries: turn.retries,
    requests: number(requests),
    costUsd: number(costUsd),
  }));
});
