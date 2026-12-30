import { expect } from "bun:test";

import type { ProviderLimitsSummary } from "@aqt/turnstash-api";
import type { ProviderId } from "@aqt/turnstash-core";
import { eq, sql } from "drizzle-orm";
import { Clock, Effect } from "effect";

import { createPlan } from "../src/admin.ts";
import { cacheBreaks } from "../src/analysis.ts";
import { currentLimitsReport } from "../src/current-limits.ts";
import { Db } from "../src/db/client.ts";
import { conversations, limitHits, limitSamples } from "../src/db/schema.ts";
import { applyLimitBatch, limitDrain, limitsReport, limitsOverview } from "../src/limits.ts";
import { monthlyProration } from "../src/stats.ts";
import {
  dbTest,
  insertConversation,
  insertRequests,
  machineA,
  rowCount,
  type SeededRequest,
} from "./support.ts";

const hour = 3_600_000;
const week = 10_080;
const dayStart = Date.now() - 20 * 24 * hour;
const after = (hours: number) => new Date(dayStart + hours * hour);
const iso = (hours: number) => after(hours).toISOString();

/** A conversation with requests at the given hours, each with its cost or more. */
const seedConversation = Effect.fn("test.seedConversation")(function* (
  provider: ProviderId,
  title: string,
  requests: ReadonlyArray<readonly [hours: number, costUsd: number, SeededRequest?]>,
) {
  const id = yield* insertConversation({
    provider,
    title,
    projectPath: "/home/dev/project",
    projectKey: "project",
    startedAt: after(0),
    endedAt: after(100),
  });
  yield* insertRequests(
    id,
    requests.map(([hours, costUsd, more]) => ({
      provider,
      requestedAt: after(hours),
      costUsd,
      ...more,
    })),
  );
  return id;
});

const reading = (hours: number, usedPercent: number, resetsAt: number, windowMinutes = week) => ({
  provider: "codex" as const,
  windowMinutes,
  observedAt: iso(hours),
  usedPercent,
  resetsAt: iso(resetsAt),
});
type Reading = Parameters<typeof applyLimitBatch>[0]["readings"][number];
const observe = (...readings: ReadonlyArray<Reading>) =>
  applyLimitBatch({ machineId: machineA, readings });

/** Adds a Codex plan and returns what it costs between two hours. */
const codexPlan = (monthlyPrice: number) =>
  Effect.map(
    createPlan({ provider: "codex", name: "Plan", monthlyPrice, startedOn: "2020-01-01" }),
    (plan) => (from: number, to: number) =>
      monthlyProration(
        { ...plan, monthlyPrice: String(monthlyPrice) },
        { from: after(from), to: after(to) },
      ),
  );

dbTest(
  "the report prices each window and values only quota that expired at its reset",
  function* () {
    yield* codexPlan(200);
    yield* seedConversation("codex", "first", [
      [1, 4],
      [2, 6],
    ]);
    yield* observe(
      reading(1, 10, 168),
      { ...reading(2, 30, 168), plan: "prolite" },
      reading(25, 1, 192),
    );
    const { providers } = yield* limitsReport({});
    const codex = providers.find((provider) => provider.provider === "codex");
    expect(codex?.plan).toBe("pro lite");
    const [replaced, reset] = codex?.series[0]?.windows ?? [];
    expect(replaced).toMatchObject({ outcome: "replaced", expiredValue: [] });
    expect(replaced?.costUsd).toBeCloseTo(10);
    expect(replaced?.costPerPercentUsd).toBeCloseTo(0.3);
    expect(reset).toMatchObject({
      outcome: "reset",
      usedPercent: 1,
      expiredValue: [{ currency: "USD" }],
    });
    expect(reset?.expiredValue?.[0]?.amount).toBeGreaterThan(0);
  },
);

dbTest(
  "a second account makes spend and expired value unknown and keeps unnamed readings apart, whatever the range",
  function* () {
    yield* codexPlan(200);
    yield* seedConversation("codex", "shared", [[2, 6]]);
    const [first, second] = ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"];
    const read = Effect.gen(function* () {
      const { providers: report } = yield* limitsReport({});
      const { providers: overview } = yield* limitsOverview({ from: iso(0) });
      const window = report[0]?.series[0]?.windows[0];
      return {
        accounts: [report, overview].map((entries) => entries.map(({ account }) => account)),
        spend: [window?.requests, window?.costUsd, window?.costPerPercentUsd],
        expired: [window?.expiredValue?.length, overview[0]?.expiredValue?.length],
      };
    });

    yield* observe(reading(1, 10, 168), { ...reading(3, 30, 168), account: first });
    expect(yield* read).toEqual({
      accounts: [[first], [first]],
      spend: [1, 6, expect.closeTo(0.3)],
      expired: [1, 1],
    });

    yield* observe({ ...reading(-24 * 300, 5, -24 * 294), account: second });
    expect(yield* read).toEqual({
      accounts: [
        [first, null],
        [first, null],
      ],
      spend: [null, null, null],
      expired: [undefined, undefined],
    });
  },
);

dbTest("the same reading sent twice is stored once", function* () {
  expect((yield* observe(reading(1, 10, 168))).accepted).toBe(1);
  expect((yield* observe(reading(1, 10, 168))).accepted).toBe(0);
  expect(yield* rowCount(limitSamples)).toBe(1);
});

const usedBy = (account: string | null, windows: ReadonlyArray<{ usedPercent: number }>) => [
  account,
  ...windows.map((window) => window.usedPercent),
];
const usedInSeries = ({ account, series }: Pick<ProviderLimitsSummary, "account" | "series">) =>
  usedBy(
    account,
    series.flatMap(({ windows }) => windows),
  );

dbTest(
  "accounts of one provider stay apart, and older readings join the only account there is",
  function* () {
    const now = ((yield* Clock.currentTimeMillis) - dayStart) / hour;
    const [first, second] = ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"];
    const read = Effect.gen(function* () {
      const { providers: overview } = yield* limitsOverview({});
      const { providers: current } = yield* currentLimitsReport();
      const { providers: report } = yield* limitsReport({});
      return [
        current.map(({ account, windows }) => usedBy(account, windows)),
        overview.map(usedInSeries),
        report.map(usedInSeries),
      ];
    });

    yield* observe(reading(now - 3, 10, now + 50), {
      ...reading(now - 2, 30, now + 50),
      account: first,
    });
    for (const entries of yield* read) expect(entries).toEqual([[first, 30]]);

    yield* observe({ ...reading(now - 1, 5, now + 90), account: second });
    for (const entries of yield* read)
      expect(entries).toEqual([
        [first, 30],
        [second, 5],
        [null, 10],
      ]);
  },
);

dbTest("hits collapse in the report and disappear with their conversation", function* () {
  const db = yield* Db;
  const conversationId = yield* insertConversation();
  yield* db.insert(limitHits).values(
    [0, 0.1, 0.2].map((hours) => ({
      provider: "claude" as const,
      conversationId,
      occurredAt: after(hours),
      windowMinutes: 300,
      message: "You've hit your session limit",
    })),
  );
  const report = yield* limitsReport({});
  expect(report.providers[0]?.hits.map((hit) => hit.count)).toEqual([3]);
  yield* db.delete(conversations);
  expect((yield* limitsReport({})).providers).toEqual([]);
});

dbTest("drain attributes only the requests inside the selected span", function* () {
  yield* seedConversation("codex", "inside", [
    [1, 3],
    [3, 100],
    [3 + 0.5 / 60, 100],
  ]);
  yield* seedConversation("codex", "also-inside", [[2, 1]]);
  const drain = yield* limitDrain({ provider: "codex", from: iso(0), to: iso(3) });
  expect(drain.costUsd).toBeCloseTo(4);
  expect(drain.requests).toBe(2);
  expect(drain.conversations.map((row) => row.title)).toEqual(["inside", "also-inside"]);
  expect(drain.projects.map((row) => row.projectKey)).toEqual(["project"]);
});

dbTest("drain groups missing and literal unknown project keys into one destination", function* () {
  const db = yield* Db;
  const missing = yield* seedConversation("codex", "missing", [[1, 3]]);
  const named = yield* seedConversation("codex", "named", [[2, 7]]);
  for (const [id, projectKey, projectPath] of [
    [missing, null, null],
    [named, "unknown", "/home/dev/unknown"],
  ] as const)
    yield* db
      .update(conversations)
      .set({ projectKey, projectPath })
      .where(eq(conversations.id, id));
  expect(yield* limitDrain({ provider: "codex", from: iso(0), to: iso(3) })).toMatchObject({
    projects: [
      { projectKey: "unknown", projectPath: "/home/dev/unknown", requests: 2, costUsd: 10 },
    ],
    requests: 2,
    costUsd: 10,
  });
});

dbTest("a cache break is a request rewriting what the previous request had cached", function* () {
  yield* seedConversation("claude", "broken", [
    [0, 1, { cacheWriteTokens: 100_000 }],
    [0.05, 1, { cacheReadTokens: 100_000, cacheWriteTokens: 2_000 }],
    [0.1, 2, { cacheWriteTokens: 102_000, cacheWriteUsd: 1.5 }],
    [5, 2, { cacheWriteTokens: 102_000, cacheWriteUsd: 1.5 }],
  ]);
  yield* seedConversation("claude", "first-request-only", [[0, 1, { cacheWriteTokens: 100_000 }]]);
  const report = yield* cacheBreaks({});
  expect(report).toMatchObject({ breaks: 2, withinLifetime: 1 });
  expect(report.rewriteCostUsd).toBeCloseTo(3);
  expect(report.rows.map((row) => row.withinLifetime)).toEqual([true, false]);
  expect(report.rows[1]?.idleMinutes).toBeCloseTo(294);
});

dbTest(
  "cache expiry uses the preceding write tier and leaves ambiguous reads unknown",
  function* () {
    yield* seedConversation("claude", "ttl-switch", [
      [0, 1, { cacheWriteTokens: 100_000 }],
      [0.5, 1, { cacheWrite1hTokens: 100_000 }],
      [0.6, 1, { cacheReadTokens: 90_000, cacheWrite1hTokens: 10_000 }],
      [1, 1, { cacheWriteTokens: 100_000 }],
      [1.01, 1, { cacheReadTokens: 100_000 }],
      [1.5, 1, { cacheWriteTokens: 100_000 }],
    ]);
    const report = yield* cacheBreaks({});
    expect(report).toMatchObject({ breaks: 3, unknownLifetime: 1, withinLifetime: 1 });
    expect(report.rows.map((row) => row.withinLifetime)).toEqual([false, true, null]);
  },
);

dbTest("history keeps current points and skips unrelated windows in between", function* () {
  yield* observe(
    reading(-24 * 300, 10, -24 * 294),
    reading(-24 * 150, 20, -24 * 144),
    reading(24 * 20 - 2, 10, 24 * 21),
    reading(24 * 20 - 1, 50, 24 * 21),
  );
  const report = yield* limitsReport({ from: iso(-24 * 300), to: iso(-24 * 290) });
  const windows = report.providers[0]?.series[0]?.windows ?? [];
  expect(windows.map((window) => window.points.length)).toEqual([1, 2]);
  expect(windows[1]?.outcome).toBe("open");
});

dbTest("historical windows include readings before the requested start", function* () {
  yield* observe(reading(-24 * 150, 40, -24 * 144));
  const report = yield* limitsReport({ from: iso(-24 * 145), to: iso(-24 * 140) });
  const window = report.providers[0]?.series[0]?.windows[0];
  expect(window).toMatchObject({ outcome: "reset", usedPercent: 40 });
  expect(window?.points).toHaveLength(1);
});

dbTest(
  "expired values use overlapping windows and stay stable across historical query ranges",
  function* () {
    const costBetween = yield* codexPlan(300);
    yield* observe(
      reading(-24 * 150, 40, -24 * 144),
      reading(-24 * 144 + 1, 50, -24 * 144 + 3, 300),
      reading(1, 20, 168),
      reading(11, 50, 15, 300),
      reading(169, 50, 172, 300),
      reading(201, 50, 205, 300),
    );
    const shortWindows = (range: { from: string; to?: string }) =>
      Effect.map(
        limitsReport(range),
        ({ providers }) =>
          providers[0]?.series.find((series) => series.windowMinutes === 300)?.windows ?? [],
      );
    const expiredAt = (windows: Effect.Success<ReturnType<typeof shortWindows>>, reset: number) =>
      windows.find((window) => window.resetsAt === iso(reset))?.expiredValue;
    const recent = yield* shortWindows({ from: iso(170) });
    const historical = yield* shortWindows({ from: iso(-24 * 144 + 1), to: iso(-24 * 144 + 4) });
    const allTime = yield* shortWindows({ from: new Date(0).toISOString() });

    expect(recent).toHaveLength(3);
    for (const [windows, from, to] of [
      [recent, 168, 172],
      [recent, 200, 205],
      [historical, -24 * 144, -24 * 144 + 3],
    ] as const) {
      const [expired] = expiredAt(windows, to) ?? [];
      expect(expired?.amount).toBeCloseTo(costBetween(from, to) * 0.5);
      expect(expired?.amount).toBeGreaterThan(0);
      expect(expiredAt(allTime, to)).toEqual([expired!]);
    }
    expect(expiredAt(recent, 15)).toEqual([]);
    expect(expiredAt(allTime, 15)).toEqual([]);
  },
);

dbTest(
  "late cached readings cannot steal expiry allocation or add spend to a replaced window",
  function* () {
    const costBetween = yield* codexPlan(300);
    yield* seedConversation("codex", "replacement", [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 20],
      [73, 11],
    ]);
    yield* observe(
      reading(0, 10, 120),
      reading(1, 30, 120),
      reading(2, 30, 120),
      reading(72, 5, 240),
      reading(96, 80, 120),
      reading(120, 20, 240),
    );
    const report = yield* limitsReport({ from: iso(-48), to: iso(264) });
    const [replaced, reset] = report.providers[0]?.series[0]?.windows ?? [];
    expect(replaced).toMatchObject({ endedAt: iso(72), lastObservedAt: iso(2) });
    expect(replaced?.costUsd).toBeCloseTo(6);
    expect(replaced?.costPerPercentUsd).toBeCloseTo(0.25);
    expect(replaced?.points.map((point) => point.usedPercent)).toEqual([10, 30]);
    expect(reset?.costUsd).toBeCloseTo(11);
    expect(reset?.expiredValue?.[0]?.amount).toBeCloseTo(costBetween(72, 240) * 0.8);
  },
);

dbTest(
  "Overview keeps current and inactive meters with the full report's period expiry totals",
  function* () {
    const now = ((yield* Clock.currentTimeMillis) - dayStart) / hour;
    yield* codexPlan(200);
    yield* createPlan({
      provider: "claude",
      name: "Max",
      monthlyPrice: 100,
      currency: "EUR",
      startedOn: "2020-01-01",
    });
    yield* observe(
      reading(1, 10, 168),
      reading(2, 30, 168),
      reading(170, 10, 336),
      reading(171, 40, 336),
      reading(1, 50, 5, 300),
      { ...reading(6, 60, 10, 300), provider: "claude" },
      reading(now - 1, 20, now + 4, 300),
    );
    const allTime = { from: new Date(0).toISOString() };
    const full = yield* limitsReport(allTime);
    for (const range of [
      { ...allTime, to: iso(10_000) },
      { from: iso(168), to: iso(336) },
    ]) {
      const { providers } = yield* limitsOverview(range);
      expect(providers).toHaveLength(2);
      for (const { provider, series, expiredValue } of providers) {
        const original = full.providers.find((entry) => entry.provider === provider)?.series ?? [];
        const totals = new Map<string, number>();
        for (const window of original.flatMap(({ windows }) => windows))
          if (window.resetsAt >= range.from && window.resetsAt < range.to)
            for (const { currency, amount } of window.expiredValue ?? [])
              totals.set(currency, (totals.get(currency) ?? 0) + amount);
        expect(expiredValue).toEqual(
          [...totals].map(([currency, amount]) => ({ currency, amount })),
        );
        expect(series).toEqual(
          original.map(({ windowMinutes, windows }) => ({
            windowMinutes,
            windows: windows
              .slice(-1)
              .map(({ outcome, usedPercent, resetsAt, lastObservedAt }) => ({
                outcome,
                usedPercent,
                resetsAt,
                lastObservedAt,
              })),
          })),
        );
      }
      const shortOutcome = (id: ProviderId) =>
        providers
          .find((entry) => entry.provider === id)
          ?.series.find((series) => series.windowMinutes === 300)?.windows[0]?.outcome;
      expect([shortOutcome("claude"), shortOutcome("codex")]).toEqual(["reset", "open"]);
    }
  },
);

dbTest("Overview needs neither request costs nor limit-hit history", function* () {
  const db = yield* Db;
  yield* applyLimitBatch({ machineId: machineA, readings: [reading(1, 25, 168)] });
  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.execute(sql`ALTER TABLE model_requests RENAME TO unavailable_requests`);
      yield* tx.execute(sql`ALTER TABLE limit_hits RENAME TO unavailable_hits`);
      const overview = yield* limitsOverview({ from: new Date(0).toISOString() }).pipe(
        Effect.provideService(Db, tx),
      );
      expect(overview.providers[0]?.series[0]?.windows[0]?.usedPercent).toBe(25);
      yield* tx.execute(sql`ALTER TABLE unavailable_hits RENAME TO limit_hits`);
      yield* tx.execute(sql`ALTER TABLE unavailable_requests RENAME TO model_requests`);
    }),
  );
});
