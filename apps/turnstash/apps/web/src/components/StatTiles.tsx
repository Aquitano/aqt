import type { DayRow, Overall, PlanCost, Stats, SubscriptionValue } from "@aqt/turnstash-api";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { ArrowDownRightIcon, ArrowUpRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { compact, int, moneyList, pct, usd } from "../format";
import { ymd } from "../period";
import { useTokenTotal } from "../token-total";

// Change against the window of the same length before this one. Spending more reads as up in red.
const Delta = ({ now, previous }: { readonly now: number; readonly previous: number | null }) => {
  if (previous === null || previous <= 0) return null;
  const change = (now - previous) / previous;
  if (!Number.isFinite(change) || Math.abs(change) < 0.005) return null;
  return (
    <span
      title="Compared with the previous period of the same length"
      className={cn(
        "inline-flex items-center gap-0.5 text-sm font-medium tracking-normal whitespace-nowrap",
        change > 0 ? "text-destructive" : "text-success",
      )}
    >
      {change > 0 ? (
        <ArrowUpRightIcon className="size-3.5" />
      ) : (
        <ArrowDownRightIcon className="size-3.5" />
      )}
      {pct(Math.abs(change))}
    </span>
  );
};

interface MonthToDate {
  readonly spent: number;
  readonly projected: number;
  readonly dayOfMonth: number;
  readonly daysInMonth: number;
}

// Only meaningful when the window covers the month so far; a "today" view starts mid-month.
const monthToDate = (daily: ReadonlyArray<DayRow>, range: Stats["range"]): MonthToDate | null => {
  const now = new Date();
  const firstOfMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
  if (range !== null && ymd(new Date(range.from)) > firstOfMonth) return null;
  const spent = daily
    .filter((day) => day.date >= firstOfMonth)
    .reduce((sum, day) => sum + day.costUsd, 0);
  const dayOfMonth = now.getDate();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  return { spent, projected: (spent / dayOfMonth) * daysInMonth, dayOfMonth, daysInMonth };
};

const totalsByCurrency = (rows: ReadonlyArray<SubscriptionValue>): ReadonlyArray<PlanCost> => {
  const totals = new Map<string, number>();
  for (const { currency, amount } of rows.flatMap((row) => row.planCosts))
    totals.set(currency, (totals.get(currency) ?? 0) + amount);
  return [...totals].map(([currency, amount]) => ({ currency, amount }));
};

const CostChange = ({
  current,
  previous,
}: {
  readonly current: Overall;
  readonly previous: Overall | null;
}) => {
  if (
    !previous ||
    !previous.requests ||
    !current.requests ||
    previous.unpricedRequests ||
    current.unpricedRequests
  )
    return null;
  const before = previous.costUsd / previous.requests;
  const after = current.costUsd / current.requests;
  const requestChange = current.requests - previous.requests;
  const volume = requestChange * before;
  const rate = (after - before) * current.requests;
  const delta = current.costUsd - previous.costUsd;
  if (Math.abs(volume) < 0.01 && Math.abs(rate) < 0.01) return null;
  if (Math.abs(delta) < 0.01) return null;
  return (
    <div className="min-w-0 text-[13px] leading-relaxed sm:max-w-sm lg:max-w-md">
      <h3 className="font-medium">
        {usd(Math.abs(delta))} {delta > 0 ? "more" : "less"} than the previous period
      </h3>
      <p className="text-muted-foreground">
        {Math.abs(volume) >= 0.01 && (
          <>
            At the previous average cost, {int(Math.abs(requestChange))}{" "}
            {volume > 0 ? "more" : "fewer"} {Math.abs(requestChange) === 1 ? "request" : "requests"}{" "}
            {volume > 0 ? "added" : "cut"} {usd(Math.abs(volume))}.{" "}
          </>
        )}
        {Math.abs(rate) >= 0.01 && (
          <>
            The change in cost per request {rate > 0 ? "added" : "cut"} {usd(Math.abs(rate))}.
          </>
        )}
      </p>
    </div>
  );
};

const Figure = ({
  label,
  value,
  sub,
}: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly sub?: ReactNode;
}) => (
  <div className="flex min-w-0 flex-col gap-1 lg:px-5 lg:first:pl-0">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="flex flex-wrap items-baseline gap-2 text-lg leading-tight font-semibold tracking-tight">
      {value}
    </dd>
    {sub !== undefined && <dd className="text-xs text-muted-foreground">{sub}</dd>}
  </div>
);

export const StatTiles = ({
  overall,
  previous,
  daily,
  range,
  subscriptions,
}: {
  readonly overall: Overall;
  readonly previous: Overall | null;
  readonly daily: ReadonlyArray<DayRow>;
  readonly range: Stats["range"];
  readonly subscriptions: ReadonlyArray<SubscriptionValue>;
}) => {
  const month = monthToDate(daily, range);
  const cacheDenominator = overall.cacheReadTokens + overall.inputTokens;
  const cacheHitRate = cacheDenominator > 0 ? overall.cacheReadTokens / cacheDenominator : 0;
  const perConversation = overall.conversations > 0 ? overall.costUsd / overall.conversations : 0;
  const [tokenTotal] = useTokenTotal();
  const withCache = tokenTotal === "withCache";
  const cacheTokens = overall.cacheReadTokens + overall.cacheWriteTokens;
  const tokens = overall.inputTokens + overall.outputTokens + (withCache ? cacheTokens : 0);
  const tokenBreakdown = (format: (value: number) => string) =>
    [
      `${format(overall.inputTokens)} in`,
      `${format(overall.outputTokens)} out`,
      ...(withCache ? [`${format(cacheTokens)} cache`] : []),
    ].join(", ");

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
        <div className="min-w-0">
          <h2 className="text-sm font-medium text-muted-foreground">API-equivalent cost</h2>
          <p className="mt-2 flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <span className="text-4xl leading-none font-semibold tracking-tight sm:text-[44px]">
              {usd(overall.costUsd)}
            </span>
            <Delta now={overall.costUsd} previous={previous === null ? null : previous.costUsd} />
          </p>
          <p className="mt-2 text-xs text-muted-foreground">
            What these requests would cost at pay-as-you-go API rates. {usd(perConversation)} per
            conversation
            {overall.unpricedRequests > 0 && (
              <>
                ,{" "}
                <Link
                  to="/settings"
                  className="text-foreground underline underline-offset-2 hover:decoration-primary"
                >
                  {int(overall.unpricedRequests)} requests unpriced
                </Link>
              </>
            )}
            .
          </p>
        </div>
        <CostChange current={overall} previous={previous} />
      </div>
      <dl className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-4 border-t pt-4 sm:grid-cols-3 lg:grid-cols-5 lg:gap-x-0 lg:divide-x lg:divide-border">
        {subscriptions.length > 0 && (
          <Figure
            label="Subscriptions"
            value={moneyList(totalsByCurrency(subscriptions))}
            sub="plan cost over this window"
          />
        )}
        <Figure
          label="Conversations"
          value={
            <>
              {int(overall.conversations)}
              <Delta
                now={overall.conversations}
                previous={previous === null ? null : previous.conversations}
              />
            </>
          }
          sub={`${int(overall.requests)} requests`}
        />
        <Figure
          label="Tokens"
          value={<span title={tokenBreakdown(int)}>{compact(tokens)}</span>}
          sub={tokenBreakdown(compact)}
        />
        <Figure
          label="Cache hit rate"
          value={pct(cacheHitRate)}
          sub={`${compact(overall.cacheWriteTokens)} written`}
        />
        {month !== null && (
          <Figure
            label="Month to date"
            value={usd(month.spent)}
            sub={`on track for ${usd(month.projected)}`}
          />
        )}
      </dl>
    </div>
  );
};
