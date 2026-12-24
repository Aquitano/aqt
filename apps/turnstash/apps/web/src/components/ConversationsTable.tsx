import type { ConversationSummary } from "@aqt/turnstash-api";
import { Link } from "@tanstack/react-router";

import { dateTime, int, shortId, usd } from "../format";
import { DataTable } from "./DataTable";
import { ProviderBadge } from "./ProviderBadge";
import { ProviderIcon } from "./ProviderIcon";
import { ShareBar, shareOf } from "./Share";

export const conversationLabel = (row: ConversationSummary): string =>
  row.title ?? row.projectKey ?? shortId(row.conversationKey, 12);

export const ConversationsTable = ({
  rows,
  showShare = false,
}: {
  readonly rows: ReadonlyArray<ConversationSummary>;
  readonly showShare?: boolean;
}) => {
  const peak = rows.reduce((max, row) => Math.max(max, row.costUsd), 0);
  return (
    <DataTable
      rows={rows}
      rowKey={(row) => row.id}
      sortedBy={showShare ? "Cost" : "Started"}
      columns={[
        {
          header: "Conversation",
          primary: true,
          sortBy: conversationLabel,
          title: (row) => row.projectPath ?? row.conversationKey,
          render: (row) => (
            <>
              <Link to="/conversations/$id" params={{ id: row.id }}>
                {conversationLabel(row)}
              </Link>
              {row.title !== null && row.projectKey !== null && (
                <span className="text-xs text-muted-foreground"> {row.projectKey}</span>
              )}
              <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground sm:hidden">
                <ProviderIcon provider={row.provider} className="size-3" />
                {dateTime(row.startedAt)}
              </span>
              {showShare && <ShareBar share={shareOf(row.costUsd, peak)} />}
            </>
          ),
        },
        {
          header: "Provider",
          secondary: true,
          sortBy: (row) => row.provider,
          render: (row) => <ProviderBadge provider={row.provider} />,
        },
        {
          header: "Started",
          secondary: true,
          sortBy: (row) => row.startedAt,
          title: (row) => row.startedAt,
          render: (row) => dateTime(row.startedAt),
        },
        { header: "Messages", value: (row) => row.messageCount, format: int, secondary: true },
        { header: "Requests", value: (row) => row.requestCount, format: int, secondary: true },
        { header: "Cost", value: (row) => row.costUsd, format: usd },
      ]}
    />
  );
};
