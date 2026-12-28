import type { CacheBreak, CacheBreakReport } from "@aqt/turnstash-api";
import { Link } from "@tanstack/react-router";

import { compact, dateTime, int, usd } from "../format";
import { DataTable } from "./DataTable";
import { Section } from "./Section";

const idleText = (row: CacheBreak): string => {
  const minutes = Math.round(row.idleMinutes);
  if (minutes < 1) return "right after the last request";
  return minutes < 90 ? `after ${minutes} min` : `after ${Math.round(minutes / 60)} h`;
};

export const CacheBreaks = ({ report }: { readonly report: CacheBreakReport }) => (
  <Section
    title="Cache breaks"
    note={
      report.breaks === 0
        ? "no conversation rewrote its cache in this period"
        : `${int(report.breaks)} ${report.breaks === 1 ? "rewrite" : "rewrites"} cost ${usd(report.rewriteCostUsd)}, ${int(report.withinLifetime)} while alive, ${int(report.breaks - report.withinLifetime - report.unknownLifetime)} after expiry${report.unknownLifetime > 0 ? `, ${int(report.unknownLifetime)} with unknown lifetime` : ""}`
    }
  >
    {report.breaks === 0 ? (
      <p className="text-muted-foreground">
        A cache break is a request that writes most of what the previous request of its conversation
        had cached, instead of reading it.
      </p>
    ) : (
      <>
        <p className="mb-2 text-xs text-muted-foreground">
          Requests that wrote most of their conversation's cache instead of reading it. A rewrite
          while the cache was alive points at a changed prefix or a switched account, and compacting
          a conversation looks the same.
        </p>
        <DataTable
          rows={report.rows}
          rowKey={(row) => row.requestId}
          collapsible
          columns={[
            {
              header: "Conversation",
              primary: true,
              title: (row) => row.modelId,
              render: (row) => (
                <Link
                  to="/conversations/$id"
                  params={{ id: row.conversationId }}
                  search={row.messageKey === null ? {} : { message: row.messageKey }}
                >
                  {row.conversationTitle ?? row.modelId}
                </Link>
              ),
            },
            {
              header: "When",
              secondary: true,
              title: (row) => row.requestedAt,
              render: (row) => dateTime(row.requestedAt),
            },
            {
              header: "Cache",
              render: (row) => (
                <>
                  {row.withinLifetime === null
                    ? "Lifetime unknown, "
                    : row.withinLifetime
                      ? "Still alive, "
                      : "Expired, "}
                  <span className="text-muted-foreground">{idleText(row)}</span>
                </>
              ),
            },
            {
              header: "Written",
              value: (row) => row.cacheWriteTokens,
              format: compact,
              title: (row) => int(row.cacheWriteTokens),
              secondary: true,
            },
            {
              header: "Read",
              value: (row) => row.cacheReadTokens,
              format: compact,
              title: (row) => int(row.cacheReadTokens),
              secondary: true,
            },
            { header: "Rewrite cost", value: (row) => row.rewriteCostUsd, format: usd },
          ]}
        />
      </>
    )}
  </Section>
);
