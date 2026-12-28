import { expect } from "bun:test";

import { eq, gt, sql } from "drizzle-orm";
import { Clock, Effect, Exit, Metric } from "effect";

import { Db } from "../src/db/client.ts";
import { limitSamples } from "../src/db/schema.ts";
import { quotaSampler, quotaMetrics } from "../src/quota-telemetry.ts";
import { dbTest, insertSamples } from "./support.ts";

const gauges = (provider: string, windowMinutes: number) =>
  Effect.forEach(Object.values(quotaMetrics), (metric) =>
    Metric.value(
      Metric.withAttributes(metric, { provider, window_minutes: String(windowMinutes) }),
    ),
  ).pipe(
    Effect.map((values) =>
      Object.fromEntries(Object.keys(quotaMetrics).map((name, i) => [name, values[i]?.value])),
    ),
  );

dbTest(
  "quota gauges sample active limits without a dashboard and clear stale or removed windows",
  function* () {
    yield* Effect.gen(function* () {
      const db = yield* Db;
      const now = yield* Clock.currentTimeMillis;
      yield* insertSamples("claude", 300, [
        [-60, 120, 60],
        [0, 120, 90],
      ]);
      yield* insertSamples("codex", 10_080, [
        [-60, 30, 60],
        [0, 30, 60],
      ]);
      yield* insertSamples("codex", 300, [[-20, -10, 100]]);
      const sample = yield* quotaSampler;
      yield* sample();
      const claude = yield* gauges("claude", 300);
      expect(claude).toMatchObject({ low: 1, remaining: 10 });
      expect(claude["sampled"]).toBeGreaterThanOrEqual(now / 1000);
      expect(yield* gauges("codex", 10_080)).toMatchObject({ unused: 1, projected: 40 });

      const failure = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            yield* tx.execute(sql`ALTER TABLE limit_samples RENAME TO unavailable_limit_samples`);
            yield* sample().pipe(Effect.provideService(Db, tx));
          }),
        )
        .pipe(Effect.exit);
      expect(Exit.isFailure(failure)).toBe(true);
      expect(yield* gauges("claude", 300)).toEqual(claude);

      yield* db.delete(limitSamples).where(eq(limitSamples.provider, "claude"));
      yield* db
        .update(limitSamples)
        .set({ observedAt: new Date(now - 31 * 60_000) })
        .where(gt(limitSamples.observedAt, new Date(now - 60_000)));
      yield* sample();
      expect(yield* gauges("claude", 300)).toMatchObject({ low: 0, fresh: 0, observed: 0 });
      expect(yield* gauges("codex", 10_080)).toMatchObject({ unused: 0, fresh: 0 });

      yield* db.delete(limitSamples);
      yield* sample();
      expect(yield* gauges("codex", 10_080)).toMatchObject({ remaining: 0, reset: 0 });
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()));
  },
);
