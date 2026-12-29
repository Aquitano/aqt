import {
  type ConversationDetail,
  type ConversationListQuery,
  type ConversationPage,
  type ConversationSummary,
  type MessagePage,
  type MessageQuery,
  NotFound,
  type RequestDetail,
  type RequestSummary,
  type StatsFilter,
} from "@aqt/turnstash-api";
import { findPrice } from "@aqt/turnstash-pricing";
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { Effect } from "effect";

import { conversationTurnViews } from "./analysis.ts";
import { deleteUnlinkedBlobs } from "./blobs.ts";
import { lockConversations } from "./conversation-locks.ts";
import { Db, inReadSnapshot, inTransaction } from "./db/client.ts";
import {
  conversationMachines,
  conversations,
  machines,
  messages,
  modelRequests,
  sourceRecords,
  sourceStreams,
  toolExecutions,
  tombstones,
  valuations,
} from "./db/schema.ts";
import {
  activeCost,
  activeValuation,
  conversationConditions,
  number,
  unknownProject,
} from "./filters.ts";
import { commitsForConversation } from "./git.ts";
import { executionsOf, messageContent, restoreParts } from "./message-parts.ts";
import { deleteConversationSegments } from "./segments.ts";
import { readMessages, readTools } from "./transcript-blocks.ts";
import { activeCatalog, costBreakdown } from "./valuation.ts";

const tokens = (column: SQLWrapper) => sql`coalesce(sum(${column}), 0)`.mapWith(Number);

export const conversationSummaries = Effect.fn("Conversations.summaries")(function* (
  ids: ReadonlyArray<string>,
  knownCosts?: ReadonlyMap<string, number>,
) {
  if (ids.length === 0) return [];
  const db = yield* Db;
  const rows = yield* db.select().from(conversations).where(inArray(conversations.id, ids));
  const costs =
    knownCosts ??
    new Map(
      (yield* db
        .select({ id: modelRequests.conversationId, costUsd: activeCost })
        .from(modelRequests)
        .leftJoin(valuations, activeValuation)
        .where(inArray(modelRequests.conversationId, ids))
        .groupBy(modelRequests.conversationId)).map((row) => [row.id, row.costUsd]),
    );
  const links = Map.groupBy(
    yield* db
      .select()
      .from(conversationMachines)
      .where(inArray(conversationMachines.conversationId, ids)),
    (link) => link.conversationId,
  );
  return rows.map(({ startedAt, endedAt, ...row }): ConversationSummary =>
    Object.assign(row, {
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      costUsd: costs.get(row.id) ?? 0,
      machineIds: links.get(row.id)?.map((link) => link.machineId) ?? [],
    }),
  );
});

const containing = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

export const projectKeys = Effect.fn("Conversations.projectKeys")(function* (query: StatsFilter) {
  const db = yield* Db;
  const rows = yield* db
    .selectDistinct({ key: sql<string>`coalesce(${conversations.projectKey}, ${unknownProject})` })
    .from(conversations)
    .where(conversationConditions(query))
    .orderBy(sql`1`);
  return rows.map(({ key }) => key);
});

const matchesSession = (query: string) => {
  const pattern = containing(query);
  return or(
    ilike(conversations.title, pattern),
    ilike(conversations.projectPath, pattern),
    ilike(conversations.projectKey, pattern),
    ilike(conversations.gitBranch, pattern),
    ilike(conversations.conversationKey, pattern),
    sql`${conversations.id}::text ilike ${pattern}`,
    sql`${conversations.id} in (
      select r.session_id from analytics.t3_runs r
      join analytics.t3_threads t on t.id = r.thread_id and t.machine_id = r.machine_id
      where t.deleted_at is null and (t.title ilike ${pattern} or t.id ilike ${pattern} or t.branch ilike ${pattern})
    )`,
  );
};

export const listConversations = Effect.fn("Conversations.list")(function* (
  query: ConversationListQuery,
) {
  const db = yield* Db;
  const limit = query.limit ?? 50;
  const [cursorTime, cursorId = ""] = query.cursor?.split("|") ?? [];
  const cursorStart = new Date(Number(cursorTime));
  const rows = yield* db
    .select({ id: conversations.id, startedAt: conversations.startedAt })
    .from(conversations)
    .where(
      and(
        conversationConditions(query),
        query.q === undefined ? undefined : matchesSession(query.q),
        cursorTime === undefined
          ? undefined
          : or(
              lt(conversations.startedAt, cursorStart),
              and(eq(conversations.startedAt, cursorStart), lt(conversations.id, cursorId)),
            ),
      ),
    )
    .orderBy(desc(conversations.startedAt), desc(conversations.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const summaries = yield* conversationSummaries(page.map((row) => row.id));
  const last = page.at(-1);
  const byId = new Map(summaries.map((summary) => [summary.id, summary]));
  return {
    items: page.flatMap((row) => byId.get(row.id) ?? []),
    nextCursor:
      rows.length > limit && last !== undefined ? `${last.startedAt.getTime()}|${last.id}` : null,
  } satisfies ConversationPage;
});

const requestsWithValuation = (db: Db["Service"]) =>
  db
    .select({
      request: modelRequests,
      valuation: { costUsd: valuations.costUsd, unpricedReason: valuations.unpricedReason },
      total: sql<string>`count(*) over ()`,
    })
    .from(modelRequests)
    .leftJoin(valuations, activeValuation);

const requestSummary = ({
  request,
  valuation,
}: {
  readonly request: typeof modelRequests.$inferSelect;
  readonly valuation:
    | Pick<typeof valuations.$inferSelect, "costUsd" | "unpricedReason">
    | null
    | undefined;
}): RequestSummary => ({
  ...request,
  requestedAt: request.requestedAt.toISOString(),
  costUsd: valuation?.costUsd == null ? null : number(valuation.costUsd),
  unpricedReason: valuation ? valuation.unpricedReason : "pending",
});

// Copilot's session store can leave a long session's every request without a message.
const requestsWithoutMessageShown = 100;

export const getConversation = Effect.fn("Conversations.get")(function* (id: string) {
  const db = yield* Db;
  const [summary] = yield* conversationSummaries([id]);
  if (summary === undefined) return yield* new NotFound({ entity: "conversation", id });
  const children = yield* db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.parentId, id));
  const childSummaries = yield* conversationSummaries(children.map((row) => row.id));
  const machinesOf =
    summary.machineIds.length === 0
      ? []
      : yield* db
          .select({ id: machines.id, name: machines.name })
          .from(machines)
          .where(inArray(machines.id, [...summary.machineIds]))
          .orderBy(machines.name);
  const byModel = yield* db
    .select({
      modelId: modelRequests.modelId,
      route: modelRequests.route,
      requests: count(),
      costUsd: activeCost,
      inputTokens: tokens(modelRequests.inputTokens),
      outputTokens: tokens(modelRequests.outputTokens),
      cacheReadTokens: tokens(modelRequests.cacheReadTokens),
      cacheWriteTokens: tokens(
        sql`${modelRequests.cacheWriteTokens} + ${modelRequests.cacheWrite1hTokens}`,
      ),
    })
    .from(modelRequests)
    .leftJoin(valuations, activeValuation)
    .where(eq(modelRequests.conversationId, id))
    .groupBy(modelRequests.modelId, modelRequests.route);
  const [redactions] = yield* db
    .select({ total: tokens(sourceRecords.redactions) })
    .from(sourceRecords)
    .where(
      and(
        eq(sourceRecords.provider, summary.provider),
        eq(sourceRecords.conversationKey, summary.conversationKey),
      ),
    );
  const commits = yield* commitsForConversation(id);
  const turns = yield* conversationTurnViews(id);
  const withoutMessage = yield* requestsWithValuation(db)
    .leftJoin(
      messages,
      and(
        eq(messages.conversationId, modelRequests.conversationId),
        eq(messages.messageKey, modelRequests.messageKey),
      ),
    )
    .where(and(eq(modelRequests.conversationId, id), isNull(messages.id)))
    .orderBy(asc(modelRequests.requestedAt), asc(modelRequests.requestKey))
    .limit(requestsWithoutMessageShown);
  return {
    conversation: summary,
    children: childSummaries,
    machines: machinesOf,
    byModel,
    redactions: redactions?.total ?? 0,
    commits,
    turns,
    requestsWithoutMessage: withoutMessage.map(requestSummary),
    requestsWithoutMessageTotal: number(withoutMessage[0]?.total),
  } satisfies ConversationDetail;
});

export const getMessages = Effect.fn("Conversations.messages")(function* (
  id: string,
  cursor: string | undefined,
  limit: number,
  target: Omit<MessageQuery, "cursor" | "limit"> = {},
) {
  const db = yield* Db;
  const exists = yield* db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.id, id))
    .limit(1);
  if (exists.length === 0) return yield* new NotFound({ entity: "conversation", id });
  let startSeq: number | undefined;
  const anchor = target.message ?? target.around;
  if (anchor !== undefined) {
    const [matched] = yield* db
      .select({ seq: messages.seq })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, id),
          target.message !== undefined
            ? eq(messages.messageKey, target.message)
            : eq(messages.seq, Number(anchor)),
        ),
      )
      .limit(1);
    if (matched === undefined) return yield* new NotFound({ entity: "message", id: anchor });
    const earlier = yield* db
      .select({ seq: messages.seq })
      .from(messages)
      .where(and(eq(messages.conversationId, id), lt(messages.seq, matched.seq)))
      .orderBy(desc(messages.seq))
      .limit(Math.floor(limit / 2));
    startSeq = earlier.at(-1)?.seq ?? matched.seq;
  }
  const beforeSeq = target.before === undefined ? undefined : Number(target.before);
  const backwards = target.tail !== undefined || beforeSeq !== undefined;
  const omitDetails = target.view === "compact" || target.view === "summary";
  const rows = yield* db
    .select({
      id: messages.id,
      block: messages.block,
      messageKey: messages.messageKey,
      seq: messages.seq,
      role: messages.role,
      parentMessageKey: messages.parentMessageKey,
      createdAt: messages.createdAt,
      ...messageContent,
    })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, id),
        beforeSeq !== undefined
          ? lt(messages.seq, beforeSeq)
          : startSeq !== undefined
            ? gte(messages.seq, startSeq)
            : gt(messages.seq, cursor === undefined ? -1 : Number(cursor)),
      ),
    )
    .orderBy(backwards ? desc(messages.seq) : asc(messages.seq))
    .limit(limit + 1);
  const page = yield* readMessages(id, rows.slice(0, limit));
  if (backwards) page.reverse();
  const first = page[0];
  const last = page.at(-1);
  // The extra row tells whether the scan's own direction goes on, and only the other one needs a query.
  const behind = backwards
    ? last && gt(messages.seq, last.seq)
    : first && lt(messages.seq, first.seq);
  const hasBehind =
    behind !== undefined &&
    (yield* db
      .select({ seq: messages.seq })
      .from(messages)
      .where(and(eq(messages.conversationId, id), behind))
      .limit(1)).length > 0;
  const hasAhead = rows.length > limit;
  const [hasEarlier, hasLater] = backwards ? [hasAhead, hasBehind] : [hasBehind, hasAhead];
  const keys = page.map((row) => row.messageKey);
  const requests =
    target.view === "compact"
      ? []
      : yield* requestsWithValuation(db).where(
          and(eq(modelRequests.conversationId, id), inArray(modelRequests.messageKey, keys)),
        );
  const deferred =
    target.view === "transcript"
      ? sql<boolean>`octet_length(${toolExecutions.output}) > 4096`
      : sql<boolean>`false`;
  const executions = yield* db
    .select({
      ...getTableColumns(toolExecutions),
      input: omitDetails ? sql<null>`null` : toolExecutions.input,
      output: omitDetails
        ? sql<null>`null`
        : sql<string | null>`case when ${deferred} then null else ${toolExecutions.output} end`,
      deferred,
    })
    .from(toolExecutions)
    .where(executionsOf(id, page));
  const tools = yield* readTools(id, executions, target.view);
  const inputs = new Map(tools.map((tool) => [tool.toolKey, tool.input]));
  const requestsByMessage = Map.groupBy(requests, ({ request }) => request.messageKey);
  return {
    items: page.map(({ body, parts, createdAt, ...row }) =>
      Object.assign(row, {
        createdAt: createdAt.toISOString(),
        parts: restoreParts({ body, parts }, inputs, omitDetails),
        requests: requestsByMessage.get(row.messageKey)?.map(requestSummary) ?? [],
      }),
    ),
    toolExecutions: tools.map(({ deferred: outputDeferred, input, startedAt, endedAt, ...tool }) =>
      Object.assign(tool, {
        input: target.view === "transcript" ? null : (input ?? null),
        ...(outputDeferred ? { outputDeferred: true as const } : {}),
        startedAt: startedAt?.toISOString() ?? null,
        endedAt: endedAt?.toISOString() ?? null,
      }),
    ),
    previousCursor: hasEarlier && first !== undefined ? String(first.seq) : null,
    nextCursor: hasLater && last !== undefined ? String(last.seq) : null,
  } satisfies MessagePage;
}, inReadSnapshot);

export const getToolOutput = Effect.fn("Conversations.toolOutput")(function* (id: string) {
  const db = yield* Db;
  const [tool] = yield* db
    .select({
      id: toolExecutions.id,
      conversationId: toolExecutions.conversationId,
      block: toolExecutions.block,
      input: sql<null>`null`,
      output: toolExecutions.output,
    })
    .from(toolExecutions)
    .where(eq(toolExecutions.id, id));
  if (!tool) return yield* new NotFound({ entity: "tool execution", id });
  const [detail] = yield* readTools(tool.conversationId, [tool]);
  return { output: detail?.output ?? null };
}, inReadSnapshot);

export const getRequest = Effect.fn("Conversations.request")(function* (id: string) {
  const db = yield* Db;
  const [found] = yield* db
    .select({ request: modelRequests, conversation: conversations })
    .from(modelRequests)
    .innerJoin(conversations, eq(conversations.id, modelRequests.conversationId))
    .where(eq(modelRequests.id, id));
  if (found === undefined) return yield* new NotFound({ entity: "request", id });
  const { request, conversation } = found;
  const history = yield* db
    .select()
    .from(valuations)
    .where(eq(valuations.requestId, id))
    .orderBy(desc(valuations.computedAt));
  const active = history.find((valuation) => valuation.active);
  const priceEntry = findPrice(yield* activeCatalog(), request.modelRaw);
  const source =
    request.sourceRecordKey === null
      ? []
      : yield* db
          .select({
            streamId: sourceStreams.streamId,
            recordKey: sourceRecords.recordKey,
            machineId: sourceStreams.machineId,
          })
          .from(sourceRecords)
          .innerJoin(sourceStreams, eq(sourceStreams.id, sourceRecords.streamRef))
          .where(
            and(
              eq(sourceRecords.provider, conversation.provider),
              eq(sourceRecords.conversationKey, conversation.conversationKey),
              eq(sourceRecords.recordKey, request.sourceRecordKey),
            ),
          )
          .limit(1);
  return {
    request: requestSummary({ request, valuation: active }),
    provider: conversation.provider,
    conversationKey: conversation.conversationKey,
    conversationTitle: conversation.title,
    valuations: yield* Effect.forEach(history, (valuation) =>
      Effect.map(costBreakdown(request, valuation), (breakdown) => ({
        ...valuation,
        costUsd: valuation.costUsd === null ? null : number(valuation.costUsd),
        breakdown,
        computedAt: valuation.computedAt.toISOString(),
      })),
    ),
    priceEntry:
      "kind" in priceEntry ? null : { priceKey: priceEntry.priceKey, ...priceEntry.costs },
    sourceRecord: source[0] ?? null,
  } satisfies RequestDetail;
}, inReadSnapshot);

export const deleteConversation = Effect.fn("Conversations.delete")(function* (id: string) {
  const db = yield* Db;
  const [row] = yield* db.select().from(conversations).where(eq(conversations.id, id)).limit(1);
  if (row === undefined) return yield* new NotFound({ entity: "conversation", id });
  return yield* inTransaction(
    Effect.gen(function* () {
      const tx = yield* Db;
      yield* lockConversations([{ provider: row.provider, conversationKey: row.conversationKey }]);
      yield* tx
        .insert(tombstones)
        .values({
          provider: row.provider,
          conversationKey: row.conversationKey,
          reason: "deleted via api",
        })
        .onConflictDoUpdate({
          target: [tombstones.provider, tombstones.conversationKey],
          set: { deletedAt: sql`now()` },
        });
      yield* tx
        .delete(sourceRecords)
        .where(
          and(
            eq(sourceRecords.provider, row.provider),
            eq(sourceRecords.conversationKey, row.conversationKey),
          ),
        );
      yield* deleteConversationSegments(row.provider, row.conversationKey);
      yield* tx.delete(conversations).where(eq(conversations.id, id));
      yield* deleteUnlinkedBlobs();
    }),
  );
});
