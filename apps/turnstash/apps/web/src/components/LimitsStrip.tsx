import { providerLabels, type ProviderLimitsSummary } from "@aqt/turnstash-api";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { relativeTime, weekdayTime } from "../format";
import {
  accountKey,
  accountLabel,
  openWindowOf,
  primarySeriesOf,
  staleReading,
  windowLabel,
} from "../limits-model";
import { ProviderIcon } from "./ProviderIcon";
import { surface } from "./Section";
import { UseFirstLine } from "./UseFirstLine";

const Meter = ({
  limits,
  account,
}: {
  readonly limits: ProviderLimitsSummary;
  readonly account: string | null;
}) => {
  const series = primarySeriesOf(limits.series);
  const latest = series?.windows.at(-1);
  if (series === undefined || latest === undefined) return null;
  const open = openWindowOf(series);
  const left = open === null ? null : 100 - open.usedPercent;
  const stale = open === null ? null : staleReading(open.lastObservedAt);
  return (
    <Link
      to="/limits"
      className="flex min-w-44 flex-1 flex-col gap-1.5 rounded-lg outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <span className="flex items-baseline justify-between gap-3">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <ProviderIcon provider={limits.provider} className="size-3.5" />
          {providerLabels[limits.provider]}
        </span>
        {left === null ? (
          <span className="text-muted-foreground">Unknown</span>
        ) : (
          <span className="font-medium">{Math.round(left)}% left</span>
        )}
      </span>
      <span className="block h-1 overflow-hidden rounded-full bg-muted">
        <span
          className="block h-full rounded-full"
          style={{ width: `${left ?? 0}%`, background: `var(--provider-${limits.provider})` }}
        />
      </span>
      <span className="text-xs text-muted-foreground">
        {windowLabel(series.windowMinutes)},{" "}
        {open === null
          ? `reset ${relativeTime(latest.resetsAt)}, last read ${relativeTime(latest.lastObservedAt)}`
          : `resets ${weekdayTime(Date.parse(open.resetsAt))}${stale === null ? "" : `, ${stale}`}`}
        {account !== null && `, ${account}`}
      </span>
    </Link>
  );
};

export const LimitsStrip = ({
  providers,
}: {
  readonly providers: ReadonlyArray<ProviderLimitsSummary>;
}) => {
  // Readings from before accounts were recorded leave an unnamed entry behind, which says nothing about today
  // once its windows have passed.
  const withReadings = providers.filter(
    (limits) =>
      limits.series.length > 0 &&
      (limits.account !== null ||
        accountLabel(limits, providers) === null ||
        limits.series.some((series) => openWindowOf(series) !== null)),
  );
  if (withReadings.length === 0) return null;
  return (
    <section aria-label="Plan limits" className={cn(surface, "flex flex-col gap-3 p-4 sm:px-6")}>
      <div className="flex flex-wrap gap-x-8 gap-y-4">
        {withReadings.map((limits) => (
          <Meter
            key={accountKey(limits)}
            limits={limits}
            account={accountLabel(limits, withReadings)}
          />
        ))}
      </div>
      <UseFirstLine providers={withReadings} className="text-[13px]" />
    </section>
  );
};
