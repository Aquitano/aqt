import {
  type LimitSeries,
  type LimitWindow,
  providerLabels,
  providerIds,
  type ProviderId,
  type ProviderLimits,
} from "@aqt/turnstash-api";
import { Badge } from "@aqt/ui/components/badge";
import { Button, buttonVariants } from "@aqt/ui/components/button";
import { ToggleGroup, ToggleGroupItem } from "@aqt/ui/components/toggle-group";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { cn } from "cn";
import { ChevronLeftIcon, ChevronRightIcon, GaugeIcon, XIcon } from "lucide-react";
import { type ReactNode } from "react";

import { Async } from "../components/Async";
import { DataTable } from "../components/DataTable";
import { DrainRange } from "../components/DrainRange";
import { EmptyState, SyncHint } from "../components/EmptyState";
import { DrainChart, RemainingChart } from "../components/LimitChart";
import { OptionSelect } from "../components/OptionSelect";
import { Page, PageHead } from "../components/Page";
import { ProviderIcon } from "../components/ProviderIcon";
import { Section, sectionTitle, surface } from "../components/Section";
import { quietControl, Segmented } from "../components/Segmented";
import { UseFirstLine } from "../components/UseFirstLine";
import { useFilters } from "../filters";
import { dayTime, int, moneyList, relativeTime, usd, weekdayTime } from "../format";
import {
  accountKey,
  accountLabel,
  burnPerHour,
  type BurnMode,
  chartRowsOf,
  dayMs,
  drainBucketsOf,
  drainBurstsOf,
  drainSelectionOf,
  futureFactors,
  type FutureUsage,
  type LimitSpan,
  hourMs,
  latestCostPerPercent,
  openWindowOf,
  primarySeriesOf,
  paceOf,
  projectLimit,
  spanFor,
  sumCosts,
  windowLabel,
} from "../limits-model";
import { limitDrainQuery, limitsQuery } from "../queries";
import type { LimitsSearch } from "../search-state";

const noSelection = { selectionProvider: undefined, from: undefined, to: undefined };

type LimitView = "remaining" | "drain";

const viewOptions = [
  { value: "remaining", label: "Remaining" },
  { value: "drain", label: "Drain rate" },
] as const;

const burnOptions = [
  { value: "window", label: "This window" },
  { value: "6h", label: "6h" },
  { value: "3h", label: "3h" },
  { value: "1h", label: "1h" },
] as const;

const futureOptions = [
  { value: "same", label: "Same as now" },
  { value: "half", label: "Half as much" },
  { value: "double", label: "Twice as much" },
  { value: "none", label: "Stop now" },
] as const;

const providerColor = (provider: ProviderId): string => `var(--provider-${provider})`;

const percent = (value: number) => `${Math.round(value)}%`;

const dayLabel = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });

const Kpi = ({
  label,
  sub,
  children,
}: {
  readonly label: string;
  readonly sub?: ReactNode;
  readonly children: ReactNode;
}) => (
  <div className="flex min-w-0 flex-col gap-0.5 rounded-lg bg-muted/50 px-3 py-2.5">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="font-semibold whitespace-nowrap">{children}</dd>
    {sub !== undefined && <dd className="text-xs text-muted-foreground">{sub}</dd>}
  </div>
);

const paceBadge = {
  ahead: { label: "Ahead of pace", variant: "warning" },
  on: { label: "On pace", variant: "secondary" },
  under: { label: "Under pace", variant: "success" },
} as const;

const ControlGroup = ({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) => (
  <div className="flex min-w-0 flex-col gap-1.5">
    <span className="text-xs text-muted-foreground">{label}</span>
    {children}
  </div>
);

const spendLink =
  "min-w-0 truncate underline-offset-2 outline-none hover:underline focus-visible:underline";

const SpendList = <A extends { readonly costUsd: number }>({
  rows,
  rowKey,
  link,
}: {
  readonly rows: ReadonlyArray<A>;
  readonly rowKey: (row: A) => string;
  readonly link: (row: A) => ReactNode;
}) => (
  <ul className="flex min-w-0 flex-col gap-1">
    {rows.map((row) => (
      <li key={rowKey(row)} className="flex items-baseline justify-between gap-3">
        {link(row)}
        <span className="shrink-0 text-muted-foreground">{usd(row.costUsd)}</span>
      </li>
    ))}
  </ul>
);

const DrainDetails = ({
  provider,
  shared,
  selection,
  onClear,
}: {
  readonly provider: ProviderId;
  readonly shared: boolean;
  readonly selection: LimitSpan;
  readonly onClear: () => void;
}) => {
  const drain = useQuery(
    limitDrainQuery({
      provider,
      from: new Date(selection.fromMs).toISOString(),
      to: new Date(selection.toMs).toISOString(),
    }),
  );
  return (
    <div className="mt-3 rounded-xl bg-muted/40 p-3 sm:p-4">
      <div className="mb-2 flex items-center justify-between gap-3">
        <p className="font-medium" aria-live="polite" aria-atomic="true">
          {dayTime(selection.fromMs)} to {dayTime(selection.toMs)}
          {drain.data !== undefined && (
            <span className="ml-2 font-normal text-muted-foreground">
              {usd(drain.data.costUsd)} at API rates, {int(drain.data.requests)}{" "}
              {drain.data.requests === 1 ? "request" : "requests"}
              {shared && ` across all ${providerLabels[provider]} accounts`}
            </span>
          )}
        </p>
        <Button size="icon-xs" variant="ghost" aria-label="Clear selection" onClick={onClear}>
          <XIcon />
        </Button>
      </div>
      <Async query={drain}>
        {(data) =>
          data.requests === 0 ? (
            <p className="text-muted-foreground">
              No recorded requests in this interval. Usage readings may include requests that have
              not been collected.
            </p>
          ) : (
            <div className="grid gap-x-8 gap-y-3 lg:grid-cols-[3fr_2fr]">
              <SpendList
                rows={data.conversations}
                rowKey={(row) => row.id}
                link={(row) => (
                  <Link to="/conversations/$id" params={{ id: row.id }} className={spendLink}>
                    {row.title ?? row.projectKey ?? "Untitled conversation"}
                  </Link>
                )}
              />
              <SpendList
                rows={data.projects.slice(0, 8)}
                rowKey={(row) => row.projectKey}
                link={(row) => (
                  <Link
                    to="/projects/$key"
                    params={{ key: row.projectKey }}
                    className={spendLink}
                    title={row.projectPath ?? undefined}
                  >
                    {row.projectKey}
                  </Link>
                )}
              />
            </div>
          )
        }
      </Async>
    </div>
  );
};

const LimitCard = ({
  limits,
  account,
  nowMs,
  weekOffset,
  anchorMs,
  pendingHistory,
  view,
  burnMode,
  future,
}: {
  readonly limits: ProviderLimits;
  readonly account: string | null;
  readonly nowMs: number;
  readonly weekOffset: number;
  readonly anchorMs: number;
  readonly pendingHistory: boolean;
  readonly view: LimitView;
  readonly burnMode: BurnMode;
  readonly future: FutureUsage;
}) => {
  const state = useSearch({ from: "/limits" });
  const navigate = useNavigate({ from: "/limits" });
  const cardKey = account === null ? limits.provider : accountKey(limits);
  const minutes = state.windows?.[cardKey] ?? state.windows?.[limits.provider];
  const setMinutes = (window: number) =>
    void navigate({
      to: "/limits",
      search: {
        ...state,
        windows: { ...state.windows, [cardKey]: window },
        ...(state.selectionProvider === cardKey ? noSelection : {}),
      },
      resetScroll: false,
    });
  const series: LimitSeries | undefined =
    limits.series.find((candidate) => candidate.windowMinutes === minutes) ??
    primarySeriesOf(limits.series);
  const color = providerColor(limits.provider);
  const name = providerLabels[limits.provider];

  const latest = series?.windows.at(-1);
  if (series === undefined || latest === undefined)
    return (
      <Section
        title={
          <span className="flex items-center gap-2">
            <ProviderIcon provider={limits.provider} />
            {name}
            {account !== null && (
              <span className="font-normal text-muted-foreground">{account}</span>
            )}
          </span>
        }
        note={`${limits.hits.length} limit ${limits.hits.length === 1 ? "hit" : "hits"}`}
      >
        <p className="text-muted-foreground">
          {account === null
            ? `Hits are recorded, but no usage reading yet. Run turnstash sync on a machine signed in to ${name}.`
            : "Transcripts do not name the account that hit its limit."}
        </p>
      </Section>
    );

  const open = openWindowOf(series);
  const remaining = open === null ? null : 100 - open.usedPercent;
  const span = spanFor(series.windowMinutes, weekOffset, anchorMs);
  const selection = drainSelectionOf(
    state.selectionProvider === cardKey && state.from !== undefined && state.to !== undefined
      ? { fromMs: state.from, toMs: state.to }
      : null,
    span,
    nowMs,
  );
  const setSelection = (range: LimitSpan | null) => {
    const selected = drainSelectionOf(range, span, nowMs);
    void navigate({
      to: "/limits",
      search: {
        ...state,
        selectionProvider: selected === null ? undefined : cardKey,
        from: selected?.fromMs,
        to: selected?.toMs,
      },
      resetScroll: false,
    });
  };
  const baseBurn = burnPerHour(open, burnMode, nowMs);
  const burn = baseBurn * futureFactors[future];
  const projection = projectLimit({
    open,
    windowMinutes: series.windowMinutes,
    nowMs,
    burn,
    untilMs: span.toMs,
  });
  const short = series.windowMinutes < 24 * 60;
  const { rows, jumps } = chartRowsOf({
    windows: series.windows,
    projection,
    span,
    nowMs,
    stepMs: short ? 15 * 60_000 : hourMs,
  });
  const bucketMs = (short ? 3 : 6) * hourMs;
  const buckets = drainBucketsOf(series.windows, span, bucketMs, nowMs);
  const bursts = drainBurstsOf(series.windows).filter(
    (burst) => burst.toMs > span.fromMs && burst.fromMs < Math.min(span.toMs, nowMs),
  );
  const pace = paceOf(open, nowMs);
  const costPerPercent = latestCostPerPercent(series);
  const hits = limits.hits.filter(
    (hit) =>
      (hit.windowMinutes === null || hit.windowMinutes === series.windowMinutes) &&
      Date.parse(hit.at) >= span.fromMs &&
      Date.parse(hit.at) < span.toMs,
  );
  const atReset = projection.remainingAtReset;
  const label = `${name} ${windowLabel(series.windowMinutes).toLowerCase()} limit, ${remaining === null ? "current usage unknown" : `${percent(remaining)} left`}`;

  return (
    <section className={cn(surface, "p-4 sm:p-6")}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className={cn(sectionTitle, "flex min-w-0 items-center gap-2")}>
          <ProviderIcon provider={limits.provider} />
          {name}
          {(limits.plan !== null || account !== null) && (
            <span className="font-normal text-muted-foreground">
              {[limits.plan, account].filter((part) => part !== null).join(", ")}
            </span>
          )}
        </h2>
        {limits.series.length > 1 && (
          <Segmented
            label={`${name} limit window`}
            options={limits.series.map((candidate) => ({
              value: String(candidate.windowMinutes),
              label: windowLabel(candidate.windowMinutes),
            }))}
            value={String(series.windowMinutes)}
            onChange={(value) => {
              setMinutes(Number(value));
            }}
          />
        )}
      </div>

      <div className="mt-4 grid gap-x-8 gap-y-4 lg:grid-cols-[minmax(240px,1fr)_2fr]">
        <div className="flex min-w-0 flex-col gap-2.5">
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-[44px] leading-none font-semibold tracking-tight">
              {remaining === null ? "Unknown" : percent(remaining)}
            </span>
            <span className="text-muted-foreground">
              left of the {windowLabel(series.windowMinutes).toLowerCase()} window
            </span>
          </p>
          {remaining !== null && (
            <span
              className="block h-1.5 overflow-hidden rounded-full bg-muted"
              role="meter"
              aria-label={`${name} quota left`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(remaining)}
            >
              <span
                className="block h-full rounded-full"
                style={{ width: `${Math.max(0, remaining)}%`, background: color }}
              />
            </span>
          )}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {pace !== null && (
              <Badge variant={paceBadge[pace.pace].variant}>{paceBadge[pace.pace].label}</Badge>
            )}
            <span>
              {open === null
                ? `It reset ${relativeTime(latest.resetsAt)}, and no open window has been reported since. Its last reading was ${relativeTime(latest.lastObservedAt)}, at ${percent(latest.usedPercent)} used.`
                : `${percent(open.usedPercent)} used with ${percent((pace?.elapsedShare ?? 0) * 100)} of the window gone. Latest reading ${relativeTime(open.lastObservedAt)}.`}
            </span>
          </div>
        </div>
        <dl className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3">
          {open !== null && remaining !== null && (
            <>
              <Kpi
                label="Runs out"
                sub={
                  projection.emptyAtMs === null || remaining <= 0
                    ? undefined
                    : "at the chosen burn rate"
                }
              >
                {remaining <= 0
                  ? "Out now"
                  : projection.emptyAtMs === null
                    ? "Not before reset"
                    : weekdayTime(projection.emptyAtMs)}
              </Kpi>
              <Kpi
                label="Next reset"
                sub={`gives back +${Math.round(100 - (atReset ?? remaining))}%`}
              >
                {weekdayTime(Date.parse(open.resetsAt))}
              </Kpi>
              <Kpi
                label="Projected unused"
                sub={
                  atReset !== null && atReset > 0 && costPerPercent !== null
                    ? `${usd(atReset * costPerPercent)} at API rates`
                    : "left when the window resets"
                }
              >
                {atReset === null ? "Nothing" : percent(atReset)}
              </Kpi>
              <Kpi
                label="Burn rate"
                sub={burnMode === "window" ? "average this window" : `last ${burnMode}`}
              >{`${baseBurn.toFixed(1)}%/h`}</Kpi>
            </>
          )}
          {costPerPercent !== null && (
            <Kpi label="API cost per 1%" sub="latest window with usage">
              {usd(costPerPercent)}
            </Kpi>
          )}
        </dl>
      </div>

      <div className="mt-5 border-t pt-4">
        <p className="mb-2 text-xs text-muted-foreground">
          {dayLabel(span.fromMs)} to {dayLabel(span.toMs)}
        </p>
        {!pendingHistory &&
          !series.windows.some((window) =>
            window.points.some(
              (point) => Date.parse(point.at) >= span.fromMs && Date.parse(point.at) < span.toMs,
            ),
          ) && (
            <p role="status" className="mb-2 text-sm text-muted-foreground">
              No readings in this range.{" "}
              {weekOffset === 0
                ? "Sync an agent to record usage."
                : "Choose a later week to find recorded usage."}
            </p>
          )}
        {view === "remaining" ? (
          <RemainingChart
            rows={rows}
            span={span}
            nowMs={nowMs}
            color={color}
            projection={projection}
            jumps={jumps}
            hits={hits}
            bursts={bursts}
            selection={selection}
            onSelect={setSelection}
            label={label}
          />
        ) : (
          <DrainChart
            buckets={buckets}
            bucketMs={bucketMs}
            span={span}
            nowMs={nowMs}
            color={color}
            selection={selection}
            onSelect={setSelection}
            label={`${name} hourly drain rate, grouped in ${short ? "three" : "six"}-hour intervals`}
          />
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-5 gap-y-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-4 rounded-full" style={{ background: color }} />
            {view === "remaining" ? "Recorded" : `Hourly rate, ${short ? 3 : 6}-hour intervals`}
          </span>
          {view === "remaining" && projection.points.length > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <span
                className="h-0.5 w-4"
                style={{
                  background: `repeating-linear-gradient(90deg, ${color} 0 4px, transparent 4px 7px)`,
                }}
              />
              Projected
            </span>
          )}
          {view === "remaining" && hits.length > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full bg-destructive" />
              Limit hit
            </span>
          )}
        </div>
        <span>
          {view === "remaining"
            ? "Drag across the chart or choose a time range below"
            : "Select a bar or choose a time range below"}
        </span>
      </div>

      {view === "drain" && (
        <p className="mt-2 text-xs text-muted-foreground">
          Bars group reported increases. Request details cover the full interval between readings.
          Live rates use a minimum one-hour average.
        </p>
      )}

      {bursts.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-xs text-muted-foreground">Largest drains</span>
          {bursts.slice(0, 5).map((burst) => (
            <Button
              key={burst.fromMs}
              size="xs"
              variant={selection?.fromMs === burst.fromMs ? "secondary" : "ghost"}
              className={cn("font-normal", selection?.fromMs !== burst.fromMs && quietControl)}
              onClick={() => setSelection(burst)}
            >
              {`−${Math.round(burst.drop)}%`}
              <span className="text-muted-foreground">{dayTime(burst.fromMs)}</span>
            </Button>
          ))}
        </div>
      )}

      <DrainRange
        key={`${series.windowMinutes}:${span.fromMs}`}
        span={span}
        nowMs={nowMs}
        selection={selection}
        onSelect={setSelection}
      />

      {selection !== null && (selection.fromMs < span.fromMs || selection.toMs > span.toMs) && (
        <p className="mt-3 text-xs text-muted-foreground">
          This observation interval extends beyond the chart. Request details include the full
          interval.
        </p>
      )}

      {selection !== null && (
        <DrainDetails
          provider={limits.provider}
          shared={latest.costUsd === null}
          selection={selection}
          onClear={() => setSelection(null)}
        />
      )}
    </section>
  );
};

const endedText = (window: LimitWindow): string => {
  if (window.outcome !== "replaced") return "Ran to its reset";
  const days = (Date.parse(window.resetsAt) - Date.parse(window.endedAt)) / dayMs;
  if (days >= 1) {
    const count = Number(days.toFixed(1));
    return `Replaced ${count} ${count === 1 ? "day" : "days"} early`;
  }
  const minutes = Math.round(days * 24 * 60);
  if (minutes < 60) return `Replaced ${minutes} ${minutes === 1 ? "minute" : "minutes"} early`;
  const hours = Number((minutes / 60).toFixed(1));
  return `Replaced ${hours} ${hours === 1 ? "hour" : "hours"} early`;
};

const WindowLedger = ({
  providers,
  span,
}: {
  readonly providers: ReadonlyArray<ProviderLimits>;
  readonly span: LimitSpan;
}) => {
  const rows = providers
    .flatMap((limits) =>
      limits.series
        .flatMap((series) => series.windows)
        .filter(
          (window) =>
            window.outcome !== "open" &&
            Date.parse(window.endedAt) >= span.fromMs &&
            Date.parse(window.endedAt) < span.toMs,
        )
        .map((window) => ({
          provider: limits.provider,
          key: accountKey(limits),
          account: accountLabel(limits, providers),
          window,
        })),
    )
    .toSorted((a, b) => Date.parse(b.window.endedAt) - Date.parse(a.window.endedAt));
  if (rows.length === 0) return null;
  const expiredTotal = sumCosts(rows.flatMap(({ window }) => window.expiredValue ?? []));
  const costed = rows.every(({ window }) => window.expiredValue !== null)
    ? "all rows"
    : "the rows with a known cost";
  return (
    <Section
      title="How each window ended"
      note={
        expiredTotal.length > 0
          ? `${moneyList(expiredTotal)} of plan cost expired unused across ${costed}, counted once on the longest active window`
          : "quota left when each window closed"
      }
    >
      <DataTable
        rows={rows}
        rowKey={({ key, window }) => `${key}:${window.windowMinutes}:${window.resetsAt}`}
        collapsible
        columns={[
          {
            header: "Window",
            className: "whitespace-nowrap",
            render: ({ provider, account, window }) => (
              <span className="inline-flex items-center gap-2">
                <ProviderIcon provider={provider} className="size-3.5" />
                <span className="sr-only">{providerLabels[provider]} </span>
                <span>
                  {windowLabel(window.windowMinutes)}
                  {account !== null && <span className="text-muted-foreground"> {account}</span>}
                  <span className="block text-xs text-muted-foreground">
                    {dayTime(Date.parse(window.startsAt))} to {dayTime(Date.parse(window.endedAt))}
                  </span>
                </span>
              </span>
            ),
          },
          { header: "Used", value: ({ window }) => window.usedPercent, format: percent },
          {
            header: "Left",
            value: ({ window }) => 100 - window.usedPercent,
            format: percent,
          },
          {
            header: "API value",
            numeric: true,
            sortBy: ({ window }) => (window.requests === 0 ? null : window.costUsd),
            render: ({ window }) =>
              window.costUsd === null
                ? "Unknown"
                : window.requests === 0
                  ? ""
                  : usd(window.costUsd),
            secondary: true,
          },
          {
            header: "API cost per 1%",
            value: ({ window }) => window.costPerPercentUsd,
            format: usd,
            secondary: true,
          },
          {
            header: "Plan cost expired",
            numeric: true,
            secondary: true,
            render: ({ window }) =>
              window.expiredValue === null ? "Unknown" : moneyList(window.expiredValue),
          },
          {
            header: "Ended",
            numeric: true,
            className: "text-muted-foreground",
            render: ({ window }) => endedText(window),
          },
        ]}
      />
    </Section>
  );
};

const allProviders = "all";

const ProviderTabs = ({
  providers,
  value,
  onChange,
}: {
  readonly providers: ReadonlyArray<ProviderId>;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) => (
  <ToggleGroup
    aria-label="Provider"
    size="sm"
    spacing={0}
    className="flex-wrap gap-1"
    value={[value]}
    onValueChange={([next]) => {
      if (next !== undefined) onChange(next);
    }}
  >
    {[
      { key: allProviders, label: "All", icon: null },
      ...providers.map((provider) => ({
        key: provider,
        label: providerLabels[provider],
        icon: <ProviderIcon provider={provider} className="size-3.5" />,
      })),
    ].map((tab) => (
      <ToggleGroupItem
        key={tab.key}
        value={tab.key}
        className="h-8 gap-2 rounded-lg! px-3! font-normal text-muted-foreground hover:bg-muted/70 aria-pressed:bg-muted aria-pressed:text-foreground"
      >
        {tab.icon}
        {tab.label}
        {tab.key === allProviders && (
          <span className="text-muted-foreground">{providers.length}</span>
        )}
      </ToggleGroupItem>
    ))}
  </ToggleGroup>
);

const WeekLink = ({
  week,
  className,
  ...props
}: {
  readonly week: number | undefined;
  readonly disabled: boolean;
  readonly className: string;
  readonly "aria-label"?: string;
  readonly children: ReactNode;
}) => {
  const state = useSearch({ from: "/limits" });
  return (
    <Link
      to="/limits"
      search={{ ...state, week, ...noSelection }}
      resetScroll={false}
      className={cn(className, "aria-disabled:pointer-events-none aria-disabled:opacity-50")}
      {...props}
    />
  );
};

export const LimitsPage = () => {
  const state = useSearch({ from: "/limits" });
  const navigate = useNavigate({ from: "/limits" });
  const { today } = useFilters();
  const anchorMs = today.getTime();
  const weekOffset = state.week ?? 0;
  const tab = state.provider ?? allProviders;
  const view = state.view ?? "remaining";
  const burnMode = state.burn ?? "window";
  const future = state.future ?? "same";
  const update = (patch: Partial<LimitsSearch>) =>
    void navigate({
      to: "/limits",
      search: {
        ...state,
        ...("provider" in patch ? noSelection : {}),
        ...patch,
      },
      resetScroll: false,
    });
  const page = spanFor(10_080, weekOffset, anchorMs);
  const report = useQuery({
    ...limitsQuery({
      from: new Date(page.fromMs).toISOString(),
      to: new Date(page.toMs).toISOString(),
    }),
    placeholderData: keepPreviousData,
  });
  const providerCount = new Set(report.data?.providers.map(({ provider }) => provider)).size;

  return (
    <Page>
      <PageHead
        title="Limits"
        note={
          <span role="status">
            {report.isPlaceholderData
              ? "Updating limits…"
              : weekOffset < 0
                ? "Browsing history. The figures on each card show current limits."
                : providerCount > 0
                  ? `Subscription quota for ${providerCount} ${providerCount === 1 ? "provider" : "providers"}, read from your agents.`
                  : "Subscription quota read from your agents."}
          </span>
        }
        actions={
          <div role="group" aria-label="History week" className="flex items-center gap-1">
            <span className="mr-1.5 text-[13px] whitespace-nowrap text-muted-foreground">
              {dayLabel(page.fromMs)} to {dayLabel(page.toMs)}
            </span>
            <WeekLink
              week={weekOffset - 1}
              disabled={weekOffset <= -5200}
              aria-label="Previous week"
              className={buttonVariants({ size: "icon-sm", variant: "ghost" })}
            >
              <ChevronLeftIcon />
            </WeekLink>
            <WeekLink
              week={undefined}
              disabled={weekOffset === 0}
              className={cn(buttonVariants({ size: "sm", variant: "ghost" }), quietControl)}
            >
              Today
            </WeekLink>
            <WeekLink
              week={weekOffset + 1}
              disabled={weekOffset >= 0}
              aria-label="Next week"
              className={buttonVariants({ size: "icon-sm", variant: "ghost" })}
            >
              <ChevronRightIcon />
            </WeekLink>
          </div>
        }
      />
      <Async query={report}>
        {(data) => {
          if (data.providers.length === 0)
            return (
              <EmptyState
                Icon={GaugeIcon}
                title="No plan limits recorded yet"
                description="Codex reports its limits in every transcript. Claude Code's are read from its local cache. A sync brings in both."
              >
                <SyncHint />
              </EmptyState>
            );
          const nowMs = Date.parse(data.generatedAt);
          const shown = data.providers.filter(
            (limits) => tab === allProviders || limits.provider === tab,
          );
          return (
            <>
              <div className={cn(surface, "flex flex-wrap items-end gap-x-6 gap-y-3 p-3 sm:px-4")}>
                <ControlGroup label="Provider">
                  <ProviderTabs
                    providers={[...new Set(data.providers.map(({ provider }) => provider))]}
                    value={tab}
                    onChange={(value) =>
                      update({ provider: providerIds.find((provider) => provider === value) })
                    }
                  />
                </ControlGroup>
                <ControlGroup label="Chart">
                  <Segmented
                    label="Chart"
                    options={viewOptions}
                    value={view}
                    onChange={(view) => update({ view })}
                  />
                </ControlGroup>
                <ControlGroup label="Burn rate from">
                  <Segmented
                    label="Burn rate"
                    options={burnOptions}
                    value={burnMode}
                    onChange={(burn) => update({ burn })}
                  />
                </ControlGroup>
                <ControlGroup label="Projection assumes">
                  <OptionSelect
                    aria-label="Future usage"
                    className={cn("w-36", quietControl)}
                    options={futureOptions}
                    value={future}
                    onChange={(next) => update({ future: next })}
                  />
                </ControlGroup>
              </div>
              <UseFirstLine
                providers={data.providers}
                className={cn(surface, "px-4 py-2.5 sm:px-6")}
              />
              {shown.length === 0 && (
                <p className="text-muted-foreground">
                  No readings for this provider. Choose All to see the available providers.
                </p>
              )}
              {shown.map((limits) => (
                <LimitCard
                  key={accountKey(limits)}
                  limits={limits}
                  account={accountLabel(limits, data.providers)}
                  nowMs={nowMs}
                  weekOffset={weekOffset}
                  anchorMs={anchorMs}
                  pendingHistory={report.isPlaceholderData}
                  view={view}
                  burnMode={burnMode}
                  future={future}
                />
              ))}
              <WindowLedger providers={shown} span={page} />
            </>
          );
        }}
      </Async>
    </Page>
  );
};
