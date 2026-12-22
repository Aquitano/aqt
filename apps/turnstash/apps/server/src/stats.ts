import {
  type MachineDetail,
  type MachineSummary,
  Money,
  NotFound,
  type ProjectDetail,
  Uuid,
  Stats,
  type StatsDaily,
  type StatsFilter,
  type SubscriptionValue,
} from "@aqt/turnstash-api";
import type { ProviderId } from "@aqt/turnstash-core";
import { getTimezone } from "countries-and-timezones";
import { count, desc, eq, min, type SQL, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { conversationSummaries } from "./conversations.ts";
import { type Database, Db } from "./db/client.ts";
import {
  conversationMachines,
  conversations,
  machines,
  modelRequests,
  sourceRecords,
  sourceStreams,
  subscriptionPlans,
} from "./db/schema.ts";
import { jsonRows } from "./db/sql.ts";
import { dateWindow, number, projectCondition } from "./filters.ts";
import { commitsForProject } from "./git.ts";
import { messagesIn, usageByDay } from "./usage.ts";

const dayMillis = 86_400_000;

export const monthlyProration = (
  plan: { monthlyPrice: string; startedOn: string; endedOn: string | null },
  window: { from: Date; to: Date },
): number => {
  const monthlyPrice = number(plan.monthlyPrice);
  const planStart = new Date(`${plan.startedOn}T00:00:00Z`);
  const planEnd =
    plan.endedOn === null
      ? null
      : new Date(new Date(`${plan.endedOn}T00:00:00Z`).getTime() + dayMillis);
  let total = 0;
  const cursor = new Date(Date.UTC(window.from.getUTCFullYear(), window.from.getUTCMonth(), 1));
  while (cursor < window.to) {
    const monthStart = new Date(cursor);
    const monthEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    const daysInMonth = (monthEnd.getTime() - monthStart.getTime()) / dayMillis;
    const start = new Date(
      Math.max(monthStart.getTime(), planStart.getTime(), window.from.getTime()),
    );
    const end = new Date(
      Math.min(
        monthEnd.getTime(),
        planEnd?.getTime() ?? Number.POSITIVE_INFINITY,
        window.to.getTime(),
      ),
    );
    if (end > start)
      total += monthlyPrice * ((end.getTime() - start.getTime()) / dayMillis / daysInMonth);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return total;
};

// Plans billed during the window, per provider, beside the API-equivalent spend of that provider's requests.
export const subscriptionValues = Effect.fn("Stats.subscriptionValues")(function* (
  filter: StatsFilter,
  fallbackFrom: Date | null,
  apiUsdByProvider: ReadonlyMap<ProviderId, number>,
) {
  const db = yield* Db;
  const window = dateWindow(filter);
  const from = window.from ?? fallbackFrom;
  if (from === null) return [];
  const to = window.to ?? new Date();
  const plans = yield* db
    .select({
      provider: subscriptionPlans.provider,
      name: subscriptionPlans.name,
      monthlyPrice: subscriptionPlans.monthlyPrice,
      currency: subscriptionPlans.currency,
      startedOn: subscriptionPlans.startedOn,
      endedOn: subscriptionPlans.endedOn,
    })
    .from(subscriptionPlans)
    .where(
      filter.provider === undefined ? undefined : eq(subscriptionPlans.provider, filter.provider),
    )
    .orderBy(subscriptionPlans.startedOn);
  const byProvider = new Map<ProviderId, { plans: Set<string>; costs: Map<string, number> }>();
  for (const plan of plans) {
    const cost = monthlyProration(plan, { from, to });
    if (cost <= 0) continue;
    const entry = byProvider.get(plan.provider) ?? { plans: new Set(), costs: new Map() };
    entry.plans.add(plan.name);
    entry.costs.set(plan.currency, (entry.costs.get(plan.currency) ?? 0) + cost);
    byProvider.set(plan.provider, entry);
  }
  return [...byProvider]
    .map(([provider, entry]): SubscriptionValue => ({
      provider,
      plans: [...entry.plans],
      planCosts: [...entry.costs].map(([currency, amount]) => ({ currency, amount })),
      apiUsd: apiUsdByProvider.get(provider) ?? 0,
    }))
    .toSorted((a, b) => b.apiUsd - a.apiUsd);
});

const withoutMachine = ({ machineId: _machineId, ...rest }: StatsFilter): StatsFilter => rest;

export const machineRoster = Effect.fn("Stats.machineRoster")(function* () {
  const db = yield* Db;
  return yield* db
    .select({ id: machines.id, name: machines.name })
    .from(machines)
    .orderBy(machines.name);
});

const machinesWithCosts = (
  rows: ReadonlyArray<typeof machines.$inferSelect>,
  costs: ReadonlyArray<{
    readonly machineId: string;
    readonly costUsd: string | number;
    readonly conversations: number;
  }>,
) => {
  const byMachine = new Map(costs.map((row) => [row.machineId, row]));
  return rows.map((machine): MachineSummary => ({
    id: machine.id,
    name: machine.name,
    os: machine.os,
    arch: machine.arch,
    agentVersion: machine.agentVersion,
    enrolledAt: machine.enrolledAt.toISOString(),
    lastSeenAt: machine.lastSeenAt?.toISOString() ?? null,
    costUsd: number(byMachine.get(machine.id)?.costUsd),
    conversations: number(byMachine.get(machine.id)?.conversations),
  }));
};

// Browsers still report legacy names such as Asia/Calcutta, which PostgreSQL rejects when its tzdata omits the
// backward links, so days are grouped under the current IANA name. A name outside the IANA list falls back to UTC.
const sqlTimeZone = (timeZone: string | undefined): string => {
  const known = timeZone === undefined ? null : getTimezone(timeZone);
  return known === null ? "UTC" : (known.aliasOf ?? known.name);
};

const dataStartQuery = (db: Database) =>
  db.select({ first: min(modelRequests.requestedAt) }).from(modelRequests);

const Sections = Schema.Struct({
  overall: Stats.fields.overall,
  byProvider: Stats.fields.byProvider,
  byModel: Stats.fields.byModel,
  byProject: Stats.fields.byProject,
  daily: Stats.fields.daily,
  flow: Stats.fields.flow,
  top: Schema.Array(Schema.Struct({ id: Uuid, costUsd: Money })),
  machineCosts: Schema.Array(
    Schema.Struct({ machineId: Uuid, costUsd: Money, conversations: Schema.Natural }),
  ),
});

const decodeSections = Schema.decodeUnknownEffect(Sections);
const decodeOverall = Schema.decodeUnknownEffect(
  Schema.Struct({ overall: Sections.fields.overall }),
);
const decodeDaily = Schema.decodeUnknownEffect(Schema.Struct({ daily: Sections.fields.daily }));
const decodeProjects = Schema.decodeUnknownEffect(
  Schema.Struct({ byProject: Sections.fields.byProject }),
);
const decodeMachineCosts = Schema.decodeUnknownEffect(
  Schema.Struct({ machineCosts: Sections.fields.machineCosts }),
);

const costs = sql`coalesce(sum(cost_usd),0) AS "costUsd"`;
const totals = sql`${costs}, coalesce(sum(requests),0) AS requests`;
const counts = sql`${totals}, count(distinct conversation_id) AS conversations`;
const tokens = sql`
  coalesce(sum(input_tokens),0) AS "inputTokens", coalesce(sum(output_tokens),0) AS "outputTokens",
  coalesce(sum(cache_read_tokens),0) AS "cacheReadTokens", coalesce(sum(cache_write_tokens),0) AS "cacheWriteTokens"`;

// A session can span days and models. Keep those boundaries, then reuse the smaller groups across a report.
const usageGroups = (filter: StatsFilter) =>
  sql`groups AS MATERIALIZED (${usageByDay(filter, sqlTimeZone(filter.timeZone))})`;

// Each section reads the groups of one filter from a CTE, `groups` unless a report narrows it to `selected`.
const groups = sql`groups`;

// DISTINCT makes PostgreSQL hash the conversations once instead of probing the groups for every message.
const overallSection = (filter: StatsFilter, source: SQL) => sql`
  (SELECT row_to_json(summary) FROM (
    SELECT ${counts}, ${tokens}, coalesce(sum(reasoning_tokens),0) AS "reasoningTokens",
      coalesce(sum(unpriced),0) AS "unpricedRequests",
      ${messagesIn(filter, sql`SELECT DISTINCT conversation_id FROM ${source}`)} AS messages
    FROM ${source}
  ) summary) AS overall`;

const dailySection = (source: SQL) => sql`
  ${jsonRows(sql`
    SELECT day AS date, ${counts}, ${tokens}
    FROM ${source} GROUP BY day ORDER BY day`)} AS daily`;

const projectSection = (source: SQL) => sql`
  ${jsonRows(sql`
    SELECT project_key AS "projectKey", max(project_path) AS "projectPath", ${counts}
    FROM ${source} GROUP BY project_key ORDER BY "costUsd" DESC, project_key`)} AS "byProject"`;

const machineSection = sql`
  ${jsonRows(sql`
    SELECT machine_id AS "machineId", ${costs}, count(distinct conversation_id) AS conversations
    FROM groups JOIN ${conversationMachines} USING (conversation_id) GROUP BY machine_id`)} AS "machineCosts"`;

const sections = Effect.fn("Stats.sections")(function* (filter: StatsFilter) {
  const db = yield* Db;
  const selected = sql`selected`;
  const [report] = yield* db.execute(
    sql`
    WITH ${usageGroups(withoutMachine(filter))}, selected AS (
      SELECT * FROM groups
      ${
        filter.machineId === undefined
          ? sql``
          : sql`WHERE conversation_id IN (
        SELECT conversation_id FROM ${conversationMachines} WHERE machine_id = ${filter.machineId}::uuid
      )`
      }
    )
    SELECT ${overallSection(filter, selected)},
      ${jsonRows(sql`
        SELECT provider, ${counts}, sum(input_tokens) AS "inputTokens", sum(output_tokens) AS "outputTokens"
        FROM selected GROUP BY provider ORDER BY "costUsd" DESC, provider`)} AS "byProvider",
      ${jsonRows(sql`
        SELECT model_id AS "modelId", route, ${totals}, ${tokens}
        FROM selected GROUP BY model_id,route ORDER BY "costUsd" DESC, model_id, route`)} AS "byModel",
      ${projectSection(selected)},
      ${dailySection(selected)},
      ${jsonRows(sql`
        SELECT model_id AS "modelId", project_key AS "projectKey", ${costs}
        FROM selected GROUP BY model_id, project_key ORDER BY "costUsd" DESC, model_id, project_key LIMIT 40`)} AS flow,
      ${jsonRows(sql`
        SELECT conversation_id AS id, ${costs}
        FROM selected GROUP BY conversation_id ORDER BY "costUsd" DESC, conversation_id LIMIT 10`)} AS top,
      ${machineSection}
  `,
    "objects",
  );
  return yield* decodeSections(report).pipe(Effect.orDie);
});

export const overallStats = Effect.fn("Stats.overall")(function* (filter: StatsFilter) {
  const db = yield* Db;
  const [report] = yield* db.execute(
    sql`WITH ${usageGroups(filter)} SELECT ${overallSection(filter, groups)}`,
    "objects",
  );
  return (yield* decodeOverall(report).pipe(Effect.orDie)).overall;
});

export const dailyStats = Effect.fn("Stats.daily")(function* (filter: StatsFilter) {
  const db = yield* Db;
  const [[report], [start]] = yield* Effect.all(
    [
      db.execute(sql`WITH ${usageGroups(filter)} SELECT ${dailySection(groups)}`, "objects"),
      dataStartQuery(db),
    ],
    { concurrency: 2 },
  );
  return {
    dataStart: start?.first?.toISOString() ?? null,
    daily: (yield* decodeDaily(report).pipe(Effect.orDie)).daily,
  } satisfies StatsDaily;
});

export const projectRows = Effect.fn("Stats.projects")(function* (filter: StatsFilter) {
  const db = yield* Db;
  const [report] = yield* db.execute(
    sql`WITH ${usageGroups(filter)} SELECT ${projectSection(groups)}`,
    "objects",
  );
  return (yield* decodeProjects(report).pipe(Effect.orDie)).byProject;
});

export const machineSummaries = Effect.fn("Stats.machines")(function* (filter: StatsFilter) {
  const db = yield* Db;
  const roster = yield* db.select().from(machines).orderBy(machines.name);
  const [report] = yield* db.execute(
    sql`WITH ${usageGroups(withoutMachine(filter))} SELECT ${machineSection}`,
    "objects",
  );
  return machinesWithCosts(
    roster,
    (yield* decodeMachineCosts(report).pipe(Effect.orDie)).machineCosts,
  );
});

export const computeStats = Effect.fn("Stats.compute")(function* (filter: StatsFilter) {
  const db = yield* Db;
  const window = dateWindow(filter);
  const [data, first, roster] = yield* Effect.all(
    [sections(filter), dataStartQuery(db), db.select().from(machines).orderBy(machines.name)],
    { concurrency: 3 },
  );
  const { top, machineCosts, ...report } = data;
  const dataStart = first[0]?.first ?? null;
  const windowCosts = new Map(top.map((row) => [row.id, row.costUsd]));
  const [summaries, subscriptions] = yield* Effect.all(
    [
      conversationSummaries([...windowCosts.keys()], windowCosts),
      subscriptionValues(
        filter,
        dataStart,
        new Map(report.byProvider.map((row) => [row.provider, row.costUsd])),
      ),
    ],
    { concurrency: 2 },
  );
  const byId = new Map(summaries.map((row) => [row.id, row]));

  return {
    ...report,
    generatedAt: new Date().toISOString(),
    range:
      window.from && window.to
        ? { from: window.from.toISOString(), to: window.to.toISOString() }
        : null,
    dataStart: dataStart === null ? null : dataStart.toISOString(),
    byMachine: machinesWithCosts(roster, machineCosts),
    topConversations: top.flatMap((row) => byId.get(row.id) ?? []),
    subscriptions,
  } satisfies Stats;
});

type DateRange = Pick<StatsFilter, "from" | "to" | "timeZone">;

export const projectDetail = Effect.fn("Stats.projectDetail")(function* (
  projectKey: string,
  range: DateRange,
) {
  const db = yield* Db;
  const [project] = yield* db
    .select({ projectPath: conversations.projectPath })
    .from(conversations)
    .where(projectCondition(projectKey))
    .orderBy(desc(conversations.endedAt))
    .limit(1);
  if (project === undefined) return yield* new NotFound({ entity: "project", id: projectKey });
  const stats = yield* computeStats({ ...range, projectKey });
  const commits = yield* commitsForProject(projectKey);
  return { projectKey, projectPath: project.projectPath, stats, commits } satisfies ProjectDetail;
});

// A machine that has synced for months holds thousands of streams; the page lists the most recent ones.
const streamLimit = 200;

export const machineDetail = Effect.fn("Stats.machineDetail")(function* (
  machineId: string,
  range: DateRange,
) {
  const db = yield* Db;
  const [known] = yield* db
    .select({ id: machines.id })
    .from(machines)
    .where(eq(machines.id, machineId));
  if (known === undefined) return yield* new NotFound({ entity: "machine", id: machineId });
  const results = yield* Effect.all(
    {
      stats: computeStats({ ...range, machineId }),
      streamCount: db
        .select({ n: count() })
        .from(sourceStreams)
        .where(eq(sourceStreams.machineId, machineId)),
      streams: db
        .select({
          provider: sourceStreams.provider,
          streamId: sourceStreams.streamId,
          records:
            sql`(select count(*) from ${sourceRecords} where ${sourceRecords.streamRef} = ${sourceStreams.id})`.mapWith(
              Number,
            ),
          lastSeenAt: sourceStreams.lastSeenAt,
        })
        .from(sourceStreams)
        .where(eq(sourceStreams.machineId, machineId))
        .orderBy(desc(sourceStreams.lastSeenAt))
        .limit(streamLimit),
    },
    { concurrency: 3 },
  );
  const machine = results.stats.byMachine.find((candidate) => candidate.id === machineId);
  if (machine === undefined) return yield* new NotFound({ entity: "machine", id: machineId });
  return {
    machine,
    streamCount: number(results.streamCount[0]?.n),
    streams: results.streams.map((stream) => ({
      ...stream,
      records: number(stream.records),
      lastSeenAt: stream.lastSeenAt.toISOString(),
    })),
    stats: results.stats,
  } satisfies MachineDetail;
});
