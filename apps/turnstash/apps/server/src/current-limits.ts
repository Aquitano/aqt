import { type BuiltLimitWindow, limitWindowsOf } from "@aqt/turnstash-analysis";
import type { CurrentLimitsReport } from "@aqt/turnstash-api";
import { limitResetToleranceMs, providerIds } from "@aqt/turnstash-core";
import { and, eq, gt, gte, lt, or } from "drizzle-orm";
import { Array as Arr, Clock, Effect } from "effect";

import { Db } from "./db/client.ts";
import { limitSamples } from "./db/schema.ts";

type Sample = typeof limitSamples.$inferSelect;

const windowKey = (sample: Sample) => `${sample.provider}:${sample.windowMinutes}`;

export const windowsOfSamples = (
  windowMinutes: number,
  samples: ReadonlyArray<Sample>,
  nowMs: number,
) =>
  limitWindowsOf(
    windowMinutes,
    samples.map((sample) => ({
      observedAtMs: sample.observedAt.getTime(),
      usedPercent: sample.usedPercent,
      resetsAtMs: sample.resetsAt.getTime(),
    })),
    nowMs,
  );

export const currentLimitWindows = Effect.fn("Limits.currentWindows")(function* (nowMs: number) {
  const db = yield* Db;
  let batch = yield* db
    .select()
    .from(limitSamples)
    .where(gte(limitSamples.resetsAt, new Date(nowMs - limitResetToleranceMs)));
  const samples = [...batch];
  // Reset jitter can form a chain longer than the tolerance. Follow its indexed predecessors
  // until a gap proves that an earlier observation cannot belong to a current draft.
  while (batch.length > 0) {
    const earliest = Object.values(Arr.groupBy(batch, windowKey)).map((group) =>
      group.reduce((first, sample) => (sample.resetsAt < first.resetsAt ? sample : first)),
    );
    batch = yield* db
      .select()
      .from(limitSamples)
      .where(
        or(
          ...earliest.map((sample) =>
            and(
              eq(limitSamples.provider, sample.provider),
              eq(limitSamples.windowMinutes, sample.windowMinutes),
              gt(
                limitSamples.resetsAt,
                new Date(sample.resetsAt.getTime() - limitResetToleranceMs),
              ),
              lt(limitSamples.resetsAt, sample.resetsAt),
            ),
          ),
        ),
      );
    for (const sample of batch) samples.push(sample);
  }
  return Object.values(Arr.groupBy(samples, windowKey)).flatMap((group) => {
    const [{ provider, windowMinutes }] = group;
    const open = windowsOfSamples(windowMinutes, group, nowMs).findLast(
      (window) => window.outcome === "open",
    );
    return open === undefined ? [] : [{ provider, windowMinutes, open }];
  });
});

export const iso = (ms: number) => new Date(ms).toISOString();

export const limitWindowView = (
  windowMinutes: number,
  built: BuiltLimitWindow,
  points = built.points,
) => ({
  windowMinutes,
  startsAt: iso(built.startsAtMs),
  resetsAt: iso(built.resetsAtMs),
  endedAt: iso(built.endedAtMs),
  outcome: built.outcome,
  firstObservedAt: iso(built.firstObservedAtMs),
  lastObservedAt: iso(built.lastObservedAtMs),
  firstUsedPercent: built.firstUsedPercent,
  usedPercent: built.usedPercent,
  points: points.map((point) => ({ at: iso(point.atMs), usedPercent: point.usedPercent })),
});

export const currentLimitsReport = Effect.fn("Limits.currentReport")(function* () {
  const nowMs = yield* Clock.currentTimeMillis;
  const windows = yield* currentLimitWindows(nowMs);
  return {
    generatedAt: iso(nowMs),
    providers: providerIds.flatMap((provider) => {
      const own = windows
        .filter((window) => window.provider === provider)
        .toSorted((a, b) => b.windowMinutes - a.windowMinutes);
      if (own.length === 0) return [];
      return [
        {
          provider,
          windows: own.map(({ windowMinutes, open }) => {
            // Alert evaluation permits a browser clock up to a minute behind the report.
            const anchor = open.points.findLastIndex((point) => point.atMs <= nowMs - 3_660_000);
            return limitWindowView(windowMinutes, open, open.points.slice(Math.max(0, anchor)));
          }),
        },
      ];
    }),
  } satisfies CurrentLimitsReport;
});
