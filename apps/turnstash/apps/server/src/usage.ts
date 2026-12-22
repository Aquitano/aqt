import type { StatsFilter } from "@aqt/turnstash-api";
import { type AnyColumn, and, count, gte, inArray, lt, or, type SQL, sql } from "drizzle-orm";
import { Effect } from "effect";

import { Db } from "./db/client.ts";
import {
  conversations,
  messageBuckets,
  messages,
  modelRequests,
  usageBuckets,
  valuations,
} from "./db/schema.ts";
import { uuidValues } from "./db/sql.ts";
import {
  activeCost,
  activeValuation,
  conversationConditions,
  type DateWindow,
  dateWindow,
  unknownProject,
} from "./filters.ts";

const bucketMillis = 15 * 60_000;

const bucketOf = (time: AnyColumn<{ data: Date }>) =>
  sql<Date>`date_bin('15 minutes', ${time}, 'epoch')`.as("bucket");

const within = (conversationId: AnyColumn, ids: ReadonlyArray<string> | undefined) =>
  ids === undefined ? undefined : inArray(conversationId, sql`(${uuidValues(ids)})`);

/**
 * Locks the specified conversations, or those with requests during a catalog swap.
 * Deletion locks a conversation before its valuations. Pricing needs the same order because inserting
 * usage buckets takes a key-share lock on the conversation after the valuation updates.
 */
export const holdConversations = Effect.fn("Usage.holdConversations")(function* (
  ids?: ReadonlyArray<string>,
) {
  const db = yield* Db;
  const affected =
    within(conversations.id, ids) ??
    sql`EXISTS (SELECT 1 FROM ${modelRequests} WHERE ${modelRequests.conversationId} = ${conversations.id})`;
  yield* db.execute(
    sql`SELECT count(*) FROM (SELECT 1 FROM ${conversations} WHERE ${affected} FOR KEY SHARE) AS held`,
  );
});

const rebuildUsage = Effect.fn("Usage.rebuildUsage")(function* (
  buckets: SQL | undefined,
  requests: SQL | undefined,
) {
  const db = yield* Db;
  yield* db.delete(usageBuckets).where(buckets);
  yield* db.insert(usageBuckets).select(
    db
      .select({
        conversationId: modelRequests.conversationId,
        bucketStart: bucketOf(modelRequests.requestedAt),
        provider: modelRequests.provider,
        modelId: modelRequests.modelId,
        route: modelRequests.route,
        requests: count().as("requests"),
        unpriced: sql<number>`count(*) filter (where ${valuations.costUsd} is null)`.as("unpriced"),
        costUsd: activeCost.as("cost_usd"),
        inputTokens: sql<number>`sum(${modelRequests.inputTokens})`.as("input_tokens"),
        cacheReadTokens: sql<number>`sum(${modelRequests.cacheReadTokens})`.as("cache_read_tokens"),
        cacheWriteTokens:
          sql<number>`sum(${modelRequests.cacheWriteTokens}::bigint + ${modelRequests.cacheWrite1hTokens})`.as(
            "cache_write_tokens",
          ),
        outputTokens: sql<number>`sum(${modelRequests.outputTokens})`.as("output_tokens"),
        reasoningTokens: sql<number>`sum(${modelRequests.reasoningTokens})`.as("reasoning_tokens"),
      })
      .from(modelRequests)
      .leftJoin(valuations, activeValuation)
      .where(requests)
      .groupBy(
        modelRequests.conversationId,
        sql`bucket`,
        modelRequests.provider,
        modelRequests.modelId,
        modelRequests.route,
      ),
  );
});

/** Rebuilds the usage buckets of these conversations, or of all of them, inside the caller's transaction. */
export const refreshUsage = (ids?: ReadonlyArray<string>) =>
  rebuildUsage(within(usageBuckets.conversationId, ids), within(modelRequests.conversationId, ids));

/**
 * Rebuilds the usage buckets from the first to the last of these requests in each of their conversations, inside
 * the caller's transaction. Pricing one batch of a large conversation then leaves its other buckets alone.
 */
export const refreshUsageAround = (requestIds: ReadonlyArray<string>) => {
  const spans = sql`
    SELECT conversation_id, date_bin('15 minutes', min(requested_at), 'epoch') AS first_bucket,
      date_bin('15 minutes', max(requested_at), 'epoch') + interval '15 minutes' AS span_end
    FROM ${modelRequests} WHERE id IN (${uuidValues(requestIds)})
    GROUP BY conversation_id`;
  const inSpan = (conversationId: AnyColumn, time: AnyColumn<{ data: Date }>) =>
    sql`EXISTS (SELECT 1 FROM (${spans}) AS span WHERE span.conversation_id = ${conversationId}
      AND ${time} >= span.first_bucket AND ${time} < span.span_end)`;
  return rebuildUsage(
    inSpan(usageBuckets.conversationId, usageBuckets.bucketStart),
    inSpan(modelRequests.conversationId, modelRequests.requestedAt),
  );
};

/** Rebuilds the message buckets of these conversations, or of all of them, inside the caller's transaction. */
export const refreshMessageCounts = Effect.fn("Usage.refreshMessageCounts")(function* (
  ids?: ReadonlyArray<string>,
) {
  const db = yield* Db;
  yield* db.delete(messageBuckets).where(within(messageBuckets.conversationId, ids));
  yield* db.insert(messageBuckets).select(
    db
      .select({
        conversationId: messages.conversationId,
        bucketStart: bucketOf(messages.createdAt),
        messages: count().as("messages"),
      })
      .from(messages)
      .where(within(messages.conversationId, ids))
      .groupBy(messages.conversationId, sql`bucket`),
  );
});

const inWindow = (time: AnyColumn<{ data: Date }>, { from, to }: DateWindow): SQL =>
  and(from ? gte(time, from) : undefined, to ? lt(time, to) : undefined) ?? sql`true`;

// A filter may start or end inside a bucket. The buckets that lie completely in the window are read as they
// are, and the partial ones at its edges are counted from their rows.
const splitWindow = (filter: StatsFilter) => {
  const { from, to } = dateWindow(filter);
  const start = from && new Date(Math.ceil(from.getTime() / bucketMillis) * bucketMillis);
  const end = to && new Date(Math.floor(to.getTime() / bucketMillis) * bucketMillis);
  const edges: Array<DateWindow> = [];
  const hasWhole = start === null || end === null || start < end;
  if (!hasWhole) edges.push({ from, to });
  if (hasWhole && from && start && from < start) edges.push({ from, to: start });
  if (hasWhole && to && end && end < to) edges.push({ from: end, to });
  return {
    whole: (time: AnyColumn<{ data: Date }>): SQL =>
      hasWhole ? inWindow(time, { from: start, to: end }) : sql`false`,
    edges: (time: AnyColumn<{ data: Date }>): SQL =>
      or(...edges.map((edge) => inWindow(time, edge))) ?? sql`false`,
  };
};

/** The filtered usage per conversation, model, route and local day. */
export const usageByDay = (filter: StatsFilter, timeZone: string): SQL => {
  const { from: _from, to: _to, provider, ...scope } = filter;
  const window = splitWindow(filter);
  return sql`
    SELECT conversation_id, used.provider, model_id, route, (used_at AT TIME ZONE ${timeZone})::date AS day,
      max(coalesce(${conversations.projectKey}, ${unknownProject})) AS project_key,
      max(${conversations.projectPath}) AS project_path,
      sum(requests) AS requests, sum(unpriced) AS unpriced, sum(cost_usd) AS cost_usd,
      sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
      sum(cache_read_tokens) AS cache_read_tokens, sum(cache_write_tokens) AS cache_write_tokens,
      sum(reasoning_tokens) AS reasoning_tokens
    FROM (
      SELECT conversation_id, provider, model_id, route, bucket_start AS used_at, requests, unpriced, cost_usd,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
      FROM ${usageBuckets}
      WHERE ${window.whole(usageBuckets.bucketStart)}
      UNION ALL
      SELECT conversation_id, provider, model_id, route, requested_at, 1,
        CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END, coalesce(cost_usd, 0),
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens::bigint + cache_write_1h_tokens,
        reasoning_tokens
      FROM ${modelRequests} LEFT JOIN ${valuations} ON ${activeValuation}
      WHERE ${window.edges(modelRequests.requestedAt)}
    ) AS used
    JOIN ${conversations} ON ${conversations.id} = conversation_id
    WHERE ${conversationConditions(scope) ?? sql`true`}
      ${provider === undefined ? sql`` : sql`AND used.provider = ${provider}`}
    GROUP BY conversation_id, used.provider, model_id, route, day`;
};

/** Counts the window's messages in the conversations that a query selects. */
export const messagesIn = (filter: StatsFilter, conversationIds: SQL): SQL => {
  const window = splitWindow(filter);
  return sql`(
    (SELECT coalesce(sum(messages), 0) FROM ${messageBuckets}
      WHERE conversation_id IN (${conversationIds}) AND ${window.whole(messageBuckets.bucketStart)})
    + (SELECT count(*) FROM ${messages}
      WHERE conversation_id IN (${conversationIds}) AND ${window.edges(messages.createdAt)})
  )`;
};
