import { type BuiltLimitWindow, collapseLimitHits } from "@aqt/turnstash-analysis";
import type {
  LimitDrain,
  LimitDrainQuery,
  LimitWindow,
  LimitsQuery,
  LimitsReport,
  LimitsOverview,
  PlanCost,
  ProviderLimits,
} from "@aqt/turnstash-api";
import { limitResetToleranceMs, type LimitBatch, type ProviderId } from "@aqt/turnstash-core";
import { and, type AnyColumn, asc, count, desc, eq, gte, lte, max, or, sql } from "drizzle-orm";
import { Clock, Effect, Number as Num } from "effect";

import {
  accountsOf,
  iso,
  limitWindowView,
  namedAccounts,
  sameAccount,
  windowsOfSamples,
  withKnownAccounts,
} from "./current-limits.ts";
import { Db } from "./db/client.ts";
import {
  conversations,
  limitHits,
  limitSamples,
  modelRequests,
  subscriptionPlans,
  valuations,
} from "./db/schema.ts";
import {
  activeCost,
  activeValuation,
  dateWindow,
  number,
  requestConditions,
  unknownProject,
} from "./filters.ts";
import { scrubOptional } from "./scrub.ts";
import { monthlyProration } from "./stats.ts";

const dayMs = 86_400_000;
const historyDays = 90;
const defaultSpanDays = 14;
// A delta this small is rounding in the provider's whole-percent readings, not a cost per percent.
const minimumPercentForRate = 5;

export const applyLimitBatch = Effect.fn("Limits.applyBatch")(function* (batch: LimitBatch) {
  const db = yield* Db;
  if (batch.readings.length === 0) return { accepted: 0 };
  const inserted = yield* db
    .insert(limitSamples)
    .values(
      batch.readings.map((reading) => ({
        ...reading,
        observedAt: new Date(reading.observedAt),
        resetsAt: new Date(reading.resetsAt),
        plan: scrubOptional(reading.plan),
      })),
    )
    .onConflictDoNothing()
    .returning({ id: limitSamples.id });
  return { accepted: inserted.length };
});

interface LocatedWindow {
  readonly provider: ProviderId;
  readonly account: string | null;
  readonly windowMinutes: number;
  readonly built: BuiltLimitWindow;
}

const windowCosts = Effect.fn("Limits.windowCosts")(function* (
  windows: ReadonlyArray<LocatedWindow>,
) {
  const db = yield* Db;
  if (windows.length === 0) return new Map<number, never>();
  const spans = windows.map(
    ({ provider, built }, index) =>
      sql`(${index}::int, ${provider}::text, ${iso(built.firstObservedAtMs)}::timestamptz, ${iso(built.lastObservedAtMs)}::timestamptz)`,
  );
  const rows = yield* db.execute<{
    index: number;
    costUsd: string;
    deltaCostUsd: string;
    requests: number;
  }>(
    sql`
    SELECT span.index, ${activeCost}::text AS "costUsd",
      coalesce(sum(${valuations.costUsd}) FILTER (WHERE ${modelRequests.requestedAt} > span.first_at), 0)::text AS "deltaCostUsd",
      count(${modelRequests.id})::int AS requests
    FROM (VALUES ${sql.join(spans, sql`, `)}) AS span(index, provider, first_at, last_at)
    JOIN ${modelRequests} ON ${modelRequests.provider} = span.provider
      AND ${modelRequests.requestedAt} >= span.first_at
      AND ${modelRequests.requestedAt} <= span.last_at
    LEFT JOIN ${valuations} ON ${activeValuation}
    GROUP BY span.index`,
    "objects",
  );
  return new Map(
    rows.map(({ index, ...row }) => [
      index,
      {
        costUsd: number(row.costUsd),
        deltaCostUsd: number(row.deltaCostUsd),
        requests: row.requests,
      },
    ]),
  );
});

interface ChargeableSpan {
  fromMs: number;
  toMs: number;
}

// Each moment of plan cost belongs to the longest window active at that time.
const chargeableSpansOf = (windows: ReadonlyArray<LocatedWindow>) => {
  const spans = new Map<LocatedWindow, Array<ChargeableSpan>>();
  for (const provider of new Set(windows.map((window) => window.provider))) {
    const events = windows
      .filter(
        (window) =>
          window.provider === provider && window.built.startsAtMs < window.built.endedAtMs,
      )
      .flatMap((window) => [
        { atMs: window.built.startsAtMs, window, start: true },
        { atMs: window.built.endedAtMs, window, start: false },
      ])
      .toSorted((a, b) => a.atMs - b.atMs);
    const active = new Set<LocatedWindow>();
    let previousAtMs: number | undefined;
    for (const event of events) {
      if (previousAtMs !== undefined && previousAtMs < event.atMs) {
        let owner: LocatedWindow | undefined;
        for (const window of active)
          if (owner === undefined || window.windowMinutes > owner.windowMinutes) owner = window;
        if (owner !== undefined) {
          const owned = spans.get(owner) ?? [];
          const last = owned.at(-1);
          if (last?.toMs === previousAtMs) last.toMs = event.atMs;
          else owned.push({ fromMs: previousAtMs, toMs: event.atMs });
          spans.set(owner, owned);
        }
      }
      if (event.start) active.add(event.window);
      else active.delete(event.window);
      previousAtMs = event.atMs;
    }
  }
  return spans;
};

const expiredValueOf = (
  built: BuiltLimitWindow,
  plans: ReadonlyArray<typeof subscriptionPlans.$inferSelect>,
  spans: ReadonlyArray<ChargeableSpan>,
): ReadonlyArray<PlanCost> => {
  const unused = (100 - built.usedPercent) / 100;
  const amounts = new Map<string, number>();
  for (const plan of plans) {
    const share = spans.reduce(
      (total, span) =>
        total +
        monthlyProration(plan, {
          from: new Date(span.fromMs),
          to: new Date(span.toMs),
        }),
      0,
    );
    if (share > 0) amounts.set(plan.currency, (amounts.get(plan.currency) ?? 0) + share * unused);
  }
  return [...amounts].map(([currency, amount]) => ({ currency, amount }));
};

const planLabel = (raw: string): string =>
  raw
    .replace(/^default_claude_/, "")
    .replace(/_/g, " ")
    .replace(/^prolite$/, "pro lite");

const limitHistory = Effect.fn("Limits.history")(function* (query: LimitsQuery) {
  const db = yield* Db;
  const nowMs = yield* Clock.currentTimeMillis;
  const span = dateWindow(query);
  const spanFromMs = span.from?.getTime() ?? nowMs - defaultSpanDays * dayMs;
  const spanToMs = span.to?.getTime() ?? Number.POSITIVE_INFINITY;
  const [longest] = yield* db
    .select({ minutes: sql<number>`coalesce(max(${limitSamples.windowMinutes}), 0)::int` })
    .from(limitSamples);
  const contextMs = (longest?.minutes ?? 0) * 60_000;
  const recentSince = new Date(nowMs - historyDays * dayMs - contextMs);
  const since = new Date(Math.min(nowMs - historyDays * dayMs, spanFromMs) - contextMs);
  const until =
    span.to === null ? undefined : new Date(spanToMs + contextMs + limitResetToleranceMs);

  // The selected span with its context, and the recent history that every report keeps.
  const inHistory = (time: AnyColumn<{ data: Date }>) =>
    or(and(gte(time, since), until && lte(time, until)), gte(time, recentSince));

  const named = yield* namedAccounts();
  // Requests and plan prices name no account, so what one of several accounts spent is unknown.
  const shared = new Set(
    [...Map.groupBy(named, ({ provider }) => provider)].flatMap(([provider, own]) =>
      own.length > 1 ? [provider] : [],
    ),
  );
  const samples = withKnownAccounts(
    yield* db
      .select()
      .from(limitSamples)
      .where(or(inHistory(limitSamples.observedAt), inHistory(limitSamples.resetsAt)))
      .orderBy(asc(limitSamples.observedAt)),
    named,
  );
  const plans = yield* db.select().from(subscriptionPlans);

  const accounts = accountsOf(samples);
  const located = accounts.flatMap((entry) => {
    const own = samples.filter(sameAccount(entry));
    return [...Map.groupBy(own, (sample) => sample.windowMinutes)].flatMap(
      ([windowMinutes, group]) =>
        windowsOfSamples(windowMinutes, group, nowMs).map((built): LocatedWindow => ({
          ...entry,
          windowMinutes,
          built,
        })),
    );
  });
  return {
    nowMs,
    spanFromMs,
    spanToMs,
    inHistory,
    named,
    shared,
    samples,
    accounts,
    located,
    plans,
  };
});

// An early reset grants new quota, so only a window that ran to its reset lost what was left.
const expiredValuesOf = (
  located: ReadonlyArray<LocatedWindow>,
  plans: ReadonlyArray<typeof subscriptionPlans.$inferSelect>,
) => {
  const chargeable = chargeableSpansOf(located);
  return new Map(
    located.map(
      (window) =>
        [
          window,
          window.built.outcome === "reset"
            ? expiredValueOf(
                window.built,
                plans.filter((plan) => plan.provider === window.provider),
                chargeable.get(window) ?? [],
              )
            : [],
        ] as const,
    ),
  );
};

export const limitsReport = Effect.fn("Limits.report")(function* (query: LimitsQuery) {
  const db = yield* Db;
  const { nowMs, spanFromMs, spanToMs, inHistory, named, shared, samples, located, plans } =
    yield* limitHistory(query);
  const hitRows = yield* db.select().from(limitHits).where(inHistory(limitHits.occurredAt));
  // A hit never names its account.
  const hits = withKnownAccounts(
    [
      ...samples.map(({ provider, account }) => ({ provider, account, hit: null })),
      ...hitRows.map((hit) => ({ provider: hit.provider, account: null, hit })),
    ],
    named,
  );
  const expired = expiredValuesOf(located, plans);
  const costs = yield* windowCosts(located);
  const views = located.map((window, index) => {
    const { provider, account, windowMinutes, built } = window;
    const cost = shared.has(provider)
      ? null
      : (costs.get(index) ?? { costUsd: 0, deltaCostUsd: 0, requests: 0 });
    const rose = built.usedPercent - built.firstUsedPercent;
    const inSpan = built.endedAtMs >= spanFromMs && built.startsAtMs < spanToMs;
    const view: LimitWindow = {
      ...limitWindowView(
        windowMinutes,
        built,
        inSpan || built.outcome === "open" ? built.points : [],
      ),
      costUsd: cost?.costUsd ?? null,
      requests: cost?.requests ?? null,
      costPerPercentUsd:
        cost !== null && rose >= minimumPercentForRate && cost.deltaCostUsd > 0
          ? cost.deltaCostUsd / rose
          : null,
      expiredValue: shared.has(provider) ? null : (expired.get(window) ?? []),
    };
    return { provider, account, view };
  });

  const report: LimitsReport = {
    generatedAt: iso(nowMs),
    providers: accountsOf(hits).map((entry): ProviderLimits => {
      const isOwn = sameAccount(entry);
      const series = Map.groupBy(
        views.filter(isOwn).map(({ view }) => view),
        (view) => view.windowMinutes,
      );
      const latestPlan = samples.findLast((sample) => isOwn(sample) && sample.plan !== null)?.plan;
      return {
        ...entry,
        plan: latestPlan == null ? null : planLabel(latestPlan),
        series: [...series]
          .toSorted(([a], [b]) => b - a)
          .map(([windowMinutes, windows]) => ({ windowMinutes, windows })),
        hits: collapseLimitHits(
          hits.filter(isOwn).flatMap(({ hit }) =>
            hit === null
              ? []
              : [
                  {
                    atMs: hit.occurredAt.getTime(),
                    windowMinutes: hit.windowMinutes,
                    message: hit.message,
                  },
                ],
          ),
        ).map(({ atMs, ...hit }) => ({ at: iso(atMs), ...hit })),
      };
    }),
  };
  return report;
});

export const limitsOverview = Effect.fn("Limits.overview")(function* (query: LimitsQuery) {
  const { nowMs, spanFromMs, spanToMs, shared, accounts, located, plans } =
    yield* limitHistory(query);
  const expired = expiredValuesOf(located, plans);
  return {
    generatedAt: iso(nowMs),
    providers: accounts.map((entry) => {
      const own = located.filter(sameAccount(entry));
      const latest = new Map<number, BuiltLimitWindow>();
      const totals = new Map<string, number>();
      for (const window of own) {
        latest.set(window.windowMinutes, window.built);
        if (window.built.resetsAtMs < spanFromMs || window.built.resetsAtMs >= spanToMs) continue;
        for (const { currency, amount } of expired.get(window) ?? [])
          totals.set(currency, (totals.get(currency) ?? 0) + amount);
      }
      return {
        ...entry,
        series: [...latest]
          .toSorted(([a], [b]) => b - a)
          .map(([windowMinutes, window]) => ({
            windowMinutes,
            windows: [
              {
                outcome: window.outcome,
                usedPercent: window.usedPercent,
                resetsAt: iso(window.resetsAtMs),
                lastObservedAt: iso(window.lastObservedAtMs),
              },
            ],
          })),
        expiredValue: shared.has(entry.provider)
          ? null
          : [...totals].map(([currency, amount]) => ({ currency, amount })),
      };
    }),
  } satisfies LimitsOverview;
});

const conversationLimit = 12;

export const limitDrain = Effect.fn("Limits.drain")(function* (query: LimitDrainQuery) {
  const db = yield* Db;
  const where = requestConditions(query);
  const spend = { requests: count(), costUsd: activeCost };
  const drained = yield* db
    .select({
      id: conversations.id,
      title: conversations.title,
      projectKey: conversations.projectKey,
      ...spend,
    })
    .from(modelRequests)
    .innerJoin(conversations, eq(conversations.id, modelRequests.conversationId))
    .leftJoin(valuations, activeValuation)
    .where(where)
    .groupBy(conversations.id)
    .orderBy(desc(activeCost))
    .limit(conversationLimit);
  const projectKey =
    sql<string>`coalesce(${conversations.projectKey}, ${unknownProject})`.inlineParams();
  const projects = yield* db
    .select({
      projectKey,
      projectPath: max(conversations.projectPath),
      ...spend,
    })
    .from(modelRequests)
    .innerJoin(conversations, eq(conversations.id, modelRequests.conversationId))
    .leftJoin(valuations, activeValuation)
    .where(where)
    .groupBy(projectKey)
    .orderBy(desc(activeCost));
  return {
    costUsd: Num.sumAll(projects.map((row) => row.costUsd)),
    requests: Num.sumAll(projects.map((row) => row.requests)),
    conversations: drained,
    projects,
  } satisfies LimitDrain;
});
