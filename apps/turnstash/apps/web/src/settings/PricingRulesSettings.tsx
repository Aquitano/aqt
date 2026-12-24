import { providerLabels } from "@aqt/turnstash-api";
import type { PricingRule, PricingRuleInput } from "@aqt/turnstash-api";
import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { Spinner } from "@aqt/ui/components/spinner";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Effect } from "effect";
import { useRef, useState } from "react";

import { api } from "../api";
import { Async, RequestFailure } from "../components/Async";
import { DeleteButton } from "../components/ConfirmAction";
import { DataTable } from "../components/DataTable";
import { Section } from "../components/Section";
import { Segmented } from "../components/Segmented";
import { int, relativeTime } from "../format";
import { rulesQuery, unpricedModelsQuery } from "../queries";

type Kind = PricingRule["kind"];
type Reason = Extract<PricingRule, { kind: "unpriced" }>["reason"];

const kindOptions: ReadonlyArray<{ readonly value: Kind; readonly label: string }> = [
  { value: "alias", label: "Price as another model" },
  { value: "rate", label: "Custom rates" },
  { value: "unpriced", label: "Not billed per token" },
];
const reasonOptions: ReadonlyArray<{ readonly value: Reason; readonly label: string }> = [
  { value: "subscription", label: "Subscription" },
  { value: "free", label: "Free tier" },
  { value: "local", label: "Runs locally" },
];

const optionalRate = (value: string): number | undefined =>
  value.trim() === "" ? undefined : Number(value);
const validRate = (value: number | undefined): boolean =>
  value === undefined || (Number.isFinite(value) && value >= 0);

const NewRule = ({
  model,
  onModelChange,
  onSaved,
}: {
  readonly model: string;
  readonly onModelChange: (model: string) => void;
  readonly onSaved: () => void;
}) => {
  const [kind, setKind] = useState<Kind>("alias");
  const [target, setTarget] = useState("");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [cacheWrite, setCacheWrite] = useState("");
  const [cacheRead, setCacheRead] = useState("");
  const [reason, setReason] = useState<Reason>("subscription");

  const save = useMutation({
    mutationFn: (rule: PricingRuleInput) =>
      Effect.runPromise(api.admin.upsertRule({ payload: rule })),
    onSuccess: () => {
      onModelChange("");
      setTarget("");
      onSaved();
    },
  });

  const rule = (): PricingRule | null => {
    switch (kind) {
      case "alias":
        return target.trim() === "" ? null : { kind, target: target.trim() };
      case "rate": {
        const rates = [
          optionalRate(input),
          optionalRate(output),
          optionalRate(cacheWrite),
          optionalRate(cacheRead),
        ];
        const [inputPerMillion, outputPerMillion, cacheWritePerMillion, cacheReadPerMillion] =
          rates;
        if (
          inputPerMillion === undefined ||
          outputPerMillion === undefined ||
          !rates.every(validRate)
        )
          return null;
        return {
          kind,
          inputPerMillion,
          outputPerMillion,
          ...(cacheWritePerMillion === undefined ? {} : { cacheWritePerMillion }),
          ...(cacheReadPerMillion === undefined ? {} : { cacheReadPerMillion }),
        };
      }
      case "unpriced":
        return { kind, reason };
    }
  };
  const ready = rule();
  const field = (
    label: string,
    value: string,
    set: (next: string) => void,
    placeholder?: string,
  ) => (
    <Input
      aria-label={label}
      inputMode="decimal"
      className="h-8 w-44"
      placeholder={`${label}${placeholder === undefined ? "" : `, ${placeholder}`}`}
      value={value}
      onChange={(event) => set(event.target.value)}
    />
  );

  return (
    <div className="flex flex-col gap-3 pt-1.5">
      <form
        className="flex flex-wrap items-center gap-2 *:max-w-full"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready !== null) save.mutate({ model: model.trim(), rule: ready });
        }}
      >
        <Input
          aria-label="Model as it appears in logs"
          placeholder="model as it appears in logs"
          className="h-8 w-70"
          value={model}
          onChange={(event) => onModelChange(event.target.value)}
        />
        <Segmented label="Rule kind" options={kindOptions} value={kind} onChange={setKind} />
        {kind === "alias" && (
          <Input
            aria-label="Price as"
            placeholder="price as, e.g. claude-opus-5"
            className="h-8 w-60"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
          />
        )}
        {kind === "rate" && (
          <>
            {field("Input $/M", input, setInput)}
            {field("Output $/M", output, setOutput)}
            {field("Cache write $/M", cacheWrite, setCacheWrite, "default 1.25x input")}
            {field("Cache read $/M", cacheRead, setCacheRead, "default 0.1x input")}
          </>
        )}
        {kind === "unpriced" && (
          <Segmented label="Reason" options={reasonOptions} value={reason} onChange={setReason} />
        )}
        <Button
          size="sm"
          type="submit"
          disabled={save.isPending || model.trim() === "" || ready === null}
        >
          {save.isPending && <Spinner data-icon="inline-start" />}
          Save rule
        </Button>
      </form>
      {save.isError && <RequestFailure error={save.error} />}
    </div>
  );
};

const describe = (rule: PricingRule): string => {
  switch (rule.kind) {
    case "alias":
      return `priced as ${rule.target}`;
    case "rate": {
      const extras = [
        rule.cacheWritePerMillion === undefined
          ? null
          : `cache write $${rule.cacheWritePerMillion}`,
        rule.cacheReadPerMillion === undefined ? null : `cache read $${rule.cacheReadPerMillion}`,
      ].filter((part) => part !== null);
      return [
        `$${rule.inputPerMillion} in, $${rule.outputPerMillion} out per million`,
        ...extras,
      ].join(", ");
    }
    case "unpriced":
      return reasonOptions.find((option) => option.value === rule.reason)?.label ?? rule.reason;
  }
};

export const PricingRulesSettings = () => {
  const queryClient = useQueryClient();
  const rules = useQuery(rulesQuery());
  const unpriced = useQuery(unpricedModelsQuery());
  const [model, setModel] = useState("");
  const form = useRef<HTMLDivElement>(null);
  const pick = (picked: string) => {
    setModel(picked);
    form.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    form.current?.querySelector("input")?.focus();
  };
  const refresh = () => void queryClient.invalidateQueries();
  const remove = useMutation({
    mutationFn: (target: string) =>
      Effect.runPromise(api.admin.deleteRule({ query: { model: target } })),
    onSuccess: refresh,
  });

  return (
    <>
      <div ref={form}>
        <Section
          title="Add a pricing rule"
          note="Each rule creates a new catalog version and reprices the archive."
        >
          <NewRule model={model} onModelChange={setModel} onSaved={refresh} />
        </Section>
      </div>
      <Async query={rules}>
        {(rows) => (
          <Section title="Pricing rules" note={`${rows.length} rules`}>
            {rows.length === 0 ? (
              <p className="pt-1.5 text-xs text-muted-foreground">
                No rules yet. Built-in aliases and LiteLLM rates apply.
              </p>
            ) : (
              <DataTable
                rows={rows}
                rowKey={(row) => row.model}
                columns={[
                  { header: "Model", primary: true, render: (row) => row.model },
                  { header: "Rule", render: (row) => describe(row.rule) },
                  { header: "Updated", render: (row) => relativeTime(row.updatedAt) },
                  {
                    header: "Actions",
                    numeric: true,
                    render: (row) => (
                      <DeleteButton
                        label={`Delete rule for ${row.model}`}
                        deleting={remove.isPending && remove.variables === row.model}
                        title={`Delete pricing rule for ${row.model}?`}
                        description="This removes the pricing override and recalculates affected request costs using the remaining catalog rules."
                        actionLabel="Delete pricing rule"
                        onConfirm={() => remove.mutate(row.model)}
                      />
                    ),
                  },
                ]}
              />
            )}
            {remove.isError && <RequestFailure error={remove.error} />}
          </Section>
        )}
      </Async>
      <Async query={unpriced}>
        {(rows) => (
          <Section title="Unpriced models" note={`${rows.length} models without a rate`}>
            {rows.length === 0 ? (
              <p className="pt-1.5 text-xs text-muted-foreground">Every request has a price.</p>
            ) : (
              <DataTable
                rows={rows}
                rowKey={(row) => `${row.provider}:${row.modelRaw}`}
                columns={[
                  { header: "Model", primary: true, render: (row) => row.modelRaw },
                  { header: "Provider", render: (row) => providerLabels[row.provider] },
                  { header: "Reason", render: (row) => row.reason ?? "pending" },
                  { header: "Last seen", render: (row) => relativeTime(row.lastSeenAt) },
                  { header: "Requests", value: (row) => row.requests, format: int },
                  {
                    header: "Actions",
                    numeric: true,
                    render: (row) => (
                      <Button size="xs" variant="outline" onClick={() => pick(row.modelRaw)}>
                        Add rule
                      </Button>
                    ),
                  },
                ]}
              />
            )}
          </Section>
        )}
      </Async>
    </>
  );
};
