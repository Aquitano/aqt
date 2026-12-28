import {
  type Analysis,
  type CacheBreakReport,
  insightsOf,
  type TaskModel,
} from "@aqt/turnstash-api";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  ChartNoAxesColumnIcon,
  DatabaseIcon,
  FilePenLineIcon,
  ListChecksIcon,
  MessagesSquareIcon,
} from "lucide-react";
import { useState } from "react";

import { int, pct, preciseUsd, usd } from "../format";
import { DataTable } from "./DataTable";
import { OptionSelect } from "./OptionSelect";
import { Section, surface } from "./Section";

const icons = {
  edits: FilePenLineIcon,
  cache: DatabaseIcon,
  model: ChartNoAxesColumnIcon,
  requests: MessagesSquareIcon,
  concentration: ListChecksIcon,
};

const CompareModels = ({
  rows,
  suggested,
}: {
  readonly rows: ReadonlyArray<TaskModel>;
  readonly suggested: string | undefined;
}) => {
  const [picked, setPicked] = useState<string | null>(null);
  const categories = [...new Set(rows.map((row) => row.category))];
  const category = categories.find((item) => item === picked) ?? suggested ?? categories[0];
  const models = rows
    .filter((row) => row.category === category)
    .toSorted((a, b) => b.turns - a.turns);
  if (!category) return null;
  return (
    <Section
      title="Compare models by task"
      description="Only turns with all their requests in this period are included. The first model to answer gets the whole turn's cost. Every request needs a price."
      action={
        <OptionSelect
          aria-label="Task category"
          options={categories.map((value) => ({ value, label: value }))}
          value={category}
          onChange={setPicked}
        />
      }
    >
      <DataTable
        rows={models}
        rowKey={(row) => row.modelId}
        columns={[
          {
            header: "Primary model",
            primary: true,
            title: (row) => row.modelId,
            render: (row) => row.modelId,
          },
          { header: "Turns", value: (row) => row.turns, format: int },
          {
            header: "Requests per turn",
            value: (row) => row.requests / row.turns,
            format: (value) => value.toFixed(1),
            secondary: true,
          },
          {
            header: "Cost per turn",
            numeric: true,
            render: (row) =>
              row.unpricedRequests ? (
                <span
                  className="text-muted-foreground"
                  title={`${int(row.unpricedRequests)} requests have no price`}
                >
                  Incomplete
                </span>
              ) : (
                preciseUsd(row.costUsd / row.turns)
              ),
          },
        ]}
      />
    </Section>
  );
};

export const UsageInsights = ({
  analysis,
  cache,
}: {
  readonly analysis: Analysis;
  readonly cache: CacheBreakReport | undefined;
}) => {
  const { turns, requests, mostUsed, suggestions, comparison } = insightsOf(analysis, cache);
  if (!turns && !suggestions.length) return null;
  return (
    <>
      <section className={surface}>
        {turns > 0 && (
          <div className="p-4 sm:p-5">
            <div className="mb-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="font-semibold tracking-tight">Most used</h2>
              <span className="text-xs text-muted-foreground">
                {int(turns)} {turns === 1 ? "turn" : "turns"} · {int(requests)}{" "}
                {requests === 1 ? "request" : "requests"} · {usd(analysis.attributedCostUsd)}{" "}
                attributed to turns
              </span>
            </div>
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 xl:flex">
              {mostUsed.map(({ label, name, turns: total }) => (
                <div key={label} className="min-w-0 flex-1">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1 truncate text-sm font-semibold" title={name}>
                    {name}
                  </dd>
                  <dd
                    className="mt-1.5 flex items-center gap-2 text-xs text-muted-foreground tabular-nums"
                    title={`${int(total)} of ${int(turns)} turns`}
                  >
                    <span className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
                      <span
                        className="block h-full rounded-full bg-primary"
                        style={{ width: pct(total / turns) }}
                      />
                    </span>
                    {pct(total / turns)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        {suggestions.length > 0 && (
          <div className="border-t px-4 sm:px-5">
            <h2 className="pt-4 text-sm font-semibold tracking-tight">What to try</h2>
            <ul className="divide-y">
              {suggestions.map(({ kind, title, evidence, action, example }) => {
                const Icon = icons[kind];
                return (
                  <li key={kind} className="flex items-start gap-3 py-4">
                    <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
                    <div className="flex min-w-0 flex-1 flex-col gap-1 text-[13px] leading-relaxed wrap-anywhere">
                      <div className="flex flex-wrap items-baseline justify-between gap-1">
                        <h3 className="font-semibold">{title}</h3>
                        {example && (
                          <Link
                            className="inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-2 hover:underline"
                            to="/conversations/$id"
                            params={{ id: example.conversationId }}
                            search={example.messageKey ? { message: example.messageKey } : {}}
                            title={example.title ?? "View conversation"}
                          >
                            View example <ArrowUpRightIcon className="size-3.5" />
                          </Link>
                        )}
                      </div>
                      <p className="text-muted-foreground">{evidence}</p>
                      <p>{action}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </section>
      {analysis.byTaskModel && (
        <CompareModels rows={analysis.byTaskModel} suggested={comparison?.row.category} />
      )}
    </>
  );
};
