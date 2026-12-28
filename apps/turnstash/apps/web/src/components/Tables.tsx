import { providerLabels } from "@aqt/turnstash-api";
import type { MachineSummary, ModelRow, ProjectRow, ProviderRow } from "@aqt/turnstash-api";
import { Badge } from "@aqt/ui/components/badge";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import type { ReactNode } from "react";

import { compact, dateTime, hoursSince, int, relativeTime, usd } from "../format";
import { DataTable } from "./DataTable";
import { Section } from "./Section";
import { Share, shareOf, totalCost } from "./Share";

export const routeLabel = (route: string): string => route.charAt(0).toUpperCase() + route.slice(1);

export const ModelsTable = ({ rows }: { readonly rows: ReadonlyArray<ModelRow> }) => {
  const total = totalCost(rows);
  return (
    <Section title="By model" note={`${rows.length} models`}>
      <DataTable
        rows={rows}
        rowKey={(row) => `${row.modelId}:${row.route ?? ""}`}
        sortedBy="Cost"
        collapsible
        columns={[
          {
            header: "Model",
            primary: true,
            sortBy: (row) => row.modelId,
            render: (row) => (
              <Share
                label={row.modelId}
                share={shareOf(row.costUsd, total)}
                sub={row.route === null ? null : routeLabel(row.route)}
              />
            ),
          },
          { header: "Requests", value: (row) => row.requests, format: int, secondary: true },
          {
            header: "In",
            value: (row) => row.inputTokens,
            format: compact,
            title: (row) => int(row.inputTokens),
            secondary: true,
          },
          {
            header: "Out",
            value: (row) => row.outputTokens,
            format: compact,
            title: (row) => int(row.outputTokens),
            secondary: true,
          },
          { header: "Cost", value: (row) => row.costUsd, format: usd },
        ]}
      />
    </Section>
  );
};

export const ProjectsTable = ({ rows }: { readonly rows: ReadonlyArray<ProjectRow> }) => {
  const total = totalCost(rows);
  return (
    <Section title="By project" note={`${rows.length} projects`}>
      <DataTable
        rows={rows}
        rowKey={(row) => row.projectKey}
        sortedBy="Cost"
        collapsible
        columns={[
          {
            header: "Project",
            primary: true,
            sortBy: (row) => row.projectKey,
            render: (row) => (
              <Share
                label={
                  <Link
                    to="/projects/$key"
                    params={{ key: row.projectKey }}
                    title={row.projectPath ?? row.projectKey}
                  >
                    {row.projectKey}
                  </Link>
                }
                share={shareOf(row.costUsd, total)}
              />
            ),
          },
          {
            header: "Conversations",
            value: (row) => row.conversations,
            format: int,
            secondary: true,
          },
          { header: "Requests", value: (row) => row.requests, format: int, secondary: true },
          { header: "Cost", value: (row) => row.costUsd, format: usd },
        ]}
      />
    </Section>
  );
};

export const ProvidersTable = ({ rows }: { readonly rows: ReadonlyArray<ProviderRow> }) => {
  const total = totalCost(rows);
  return (
    <Section title="By provider" note={`${rows.length} providers`}>
      <DataTable
        rows={rows}
        rowKey={(row) => row.provider}
        columns={[
          {
            header: "Provider",
            primary: true,
            render: (row) => (
              <Share label={providerLabels[row.provider]} share={shareOf(row.costUsd, total)} />
            ),
          },
          {
            header: "Conversations",
            value: (row) => row.conversations,
            format: int,
            secondary: true,
          },
          { header: "Requests", value: (row) => row.requests, format: int, secondary: true },
          { header: "Cost", value: (row) => row.costUsd, format: usd },
        ]}
      />
    </Section>
  );
};

const freshnessDot = (lastSeenAt: string | null) => {
  const hours = hoursSince(lastSeenAt);
  return hours <= 24 ? "bg-success" : hours <= 24 * 7 ? "bg-warning" : "bg-destructive";
};

const Freshness = ({ lastSeenAt }: { readonly lastSeenAt: string | null }) => (
  <Badge variant="outline" title={lastSeenAt === null ? "Never synced" : dateTime(lastSeenAt)}>
    <span className={cn("size-1.5 rounded-full", freshnessDot(lastSeenAt))} />
    {lastSeenAt === null ? "never synced" : relativeTime(lastSeenAt)}
  </Badge>
);

const platformOf = (machine: MachineSummary) => `${machine.os} · ${machine.arch}`;

export const MachinesTable = ({
  rows,
  title,
  note,
  action,
  platform = false,
  enrolled = false,
  conversations = false,
  agent,
}: {
  readonly rows: ReadonlyArray<MachineSummary>;
  readonly title: string;
  readonly note?: ReactNode;
  readonly action?: ReactNode;
  readonly platform?: boolean;
  readonly enrolled?: boolean;
  readonly conversations?: boolean;
  readonly agent?: "column" | "inline";
}) => (
  <Section title={title} note={note} action={action}>
    <DataTable
      rows={rows}
      rowKey={(machine) => machine.id}
      columns={[
        {
          header: "Machine",
          primary: true,
          title: (machine) => (platform ? undefined : platformOf(machine)),
          render: (machine) => (
            <>
              <Link to="/machines/$id" params={{ id: machine.id }}>
                {machine.name}
              </Link>
              {agent === "inline" && (
                <span className="text-xs text-muted-foreground">
                  {" "}
                  {machine.agentVersion ?? "no agent version"}
                </span>
              )}
            </>
          ),
        },
        platform && {
          header: "Platform",
          secondary: true,
          render: (machine) => <Badge variant="secondary">{platformOf(machine)}</Badge>,
        },
        {
          header: "Last sync",
          render: (machine) => <Freshness lastSeenAt={machine.lastSeenAt} />,
        },
        enrolled && {
          header: "Enrolled",
          secondary: true,
          render: (machine) => dateTime(machine.enrolledAt),
        },
        agent === "column" && {
          header: "Agent",
          numeric: true,
          secondary: true,
          className: "text-xs text-muted-foreground",
          render: (machine) => machine.agentVersion ?? "none",
        },
        conversations && {
          header: "Conversations",
          value: (machine) => machine.conversations,
          format: int,
          secondary: true,
        },
        { header: "Cost", value: (machine) => machine.costUsd, format: usd },
      ]}
    />
  </Section>
);
