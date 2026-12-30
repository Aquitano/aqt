import { quotaStateOf } from "@aqt/turnstash-analysis";
import { Clock, Effect, Metric, Struct } from "effect";

import { accountsOf, currentLimitWindows } from "./current-limits.ts";

export const quotaMetrics = {
  remaining: Metric.gauge("turnstash_quota_remaining_percent", {
    description: "Quota remaining in the current subscription window, in percent.",
  }),
  projected: Metric.gauge("turnstash_quota_projected_remaining_percent", {
    description:
      "Projected quota remaining at reset, in percent; valid only when forecast_available is 1.",
  }),
  forecast: Metric.gauge("turnstash_quota_forecast_available", {
    description:
      "1 when the reading is fresh and there is enough history to project usage; otherwise 0.",
  }),
  reset: Metric.gauge("turnstash_quota_resets_at_seconds", {
    description: "Current quota window reset time as Unix seconds.",
  }),
  observed: Metric.gauge("turnstash_quota_observed_at_seconds", {
    description: "Latest provider quota observation time as Unix seconds.",
  }),
  fresh: Metric.gauge("turnstash_quota_fresh", {
    description: "1 when the current window has a reading no older than 30 minutes; otherwise 0.",
  }),
  low: Metric.gauge("turnstash_quota_low", {
    description:
      "1 when fresh quota is at or below 10 percent, or is projected to run out within an hour before reset.",
  }),
  unused: Metric.gauge("turnstash_quota_unused", {
    description:
      "1 when fresh quota resets within an hour with at least 20 percent projected unused and no exhausted window.",
  }),
  sampled: Metric.gauge("turnstash_quota_sampled_at_seconds", {
    description: "Latest successful quota sampler pass as Unix seconds.",
  }),
};

type QuotaValues = Record<keyof typeof quotaMetrics, number>;

const cleared: QuotaValues = {
  remaining: 0,
  projected: 0,
  forecast: 0,
  reset: 0,
  observed: 0,
  fresh: 0,
  low: 0,
  unused: 0,
  sampled: 0,
};

export const quotaSampler = Effect.sync(() => {
  // OTLP keeps exporting registered gauges, so vanished windows must explicitly clear their state.
  const known = new Map<string, Record<string, string>>();
  return Effect.fn("Telemetry.sampleQuota")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const sampled = nowMs / 1000;
    const windows = yield* currentLimitWindows(nowMs);
    const exhausted = new Set(
      windows
        .filter(({ open }) => open.usedPercent >= 100)
        .map(({ provider, account }) => `${provider}:${account ?? ""}`),
    );
    const accounts = Map.groupBy(accountsOf(windows), ({ provider }) => provider);
    const current = new Map<string, QuotaValues>();
    for (const { provider, account, windowMinutes, open } of windows) {
      // The label appears only when it is needed, so the series of a single account keeps its name.
      const label =
        (accounts.get(provider)?.length ?? 0) > 1 ? { account: account ?? "unknown" } : {};
      const key = `${provider}:${windowMinutes}:${label.account ?? ""}`;
      const state = quotaStateOf(open, nowMs, exhausted.has(`${provider}:${account ?? ""}`));
      known.set(key, { provider, window_minutes: String(windowMinutes), ...label });
      current.set(key, {
        remaining: state.remainingPercent,
        projected: state.canProject ? state.remainingAtReset : 0,
        forecast: Number(state.fresh && state.canProject),
        reset: open.resetsAtMs / 1000,
        observed: open.lastObservedAtMs / 1000,
        fresh: Number(state.fresh),
        low: Number(state.low),
        unused: Number(state.unused),
        sampled,
      });
    }
    for (const [key, attributes] of known) {
      const values = current.get(key) ?? { ...cleared, sampled };
      for (const name of Struct.keys(quotaMetrics))
        yield* Metric.update(Metric.withAttributes(quotaMetrics[name], attributes), values[name]);
    }
  });
});
