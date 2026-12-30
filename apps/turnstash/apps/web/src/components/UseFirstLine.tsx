import { providerLabels } from "@aqt/turnstash-api";
import { cn } from "cn";

import { weekdayTime } from "../format";
import { accountLabel, type PlanAccount, staleReading, useFirstOf } from "../limits-model";
import { ProviderIcon } from "./ProviderIcon";

const percent = (value: number) => `${Math.round(value)}%`;

export const UseFirstLine = ({
  providers,
  className,
}: {
  readonly providers: Parameters<typeof useFirstOf>[0];
  readonly className?: string;
}) => {
  const advice = useFirstOf(providers);
  if (advice === null) return null;
  const nameOf = (entry: PlanAccount) =>
    [providerLabels[entry.provider], accountLabel(entry, providers)].filter(Boolean).join(" ");
  const stale = staleReading(advice.lastObservedAt);
  return (
    <p className={cn("flex flex-wrap items-center gap-x-1.5", className)}>
      <ProviderIcon provider={advice.provider} className="size-3.5" />
      <span className="font-medium">Use {nameOf(advice)} first.</span>
      <span className="text-muted-foreground">
        {percent(advice.remaining)} left{stale !== null && ` when ${stale}`}, resets{" "}
        {weekdayTime(advice.resetsAtMs)}, before {nameOf(advice.next)} on{" "}
        {weekdayTime(advice.thenResetsAtMs)}.
      </span>
    </p>
  );
};
