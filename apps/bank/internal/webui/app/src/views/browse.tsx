import { Badge } from "@aqt/ui/components/badge";
import { useInfiniteQuery } from "@tanstack/react-query";
import { MessagesSquare } from "lucide-react";
import { useState } from "react";

import { Choice, type Option } from "@/components/form";
import { flatten, PagedList, Row } from "@/components/list";
import { MailboxSelect } from "@/components/mailbox-select";
import { browseThreads, PAGE_SIZE, useStats, type ThreadGroup } from "@/lib/api";
import { fmtDate, SourceBadge, threadTitle } from "@/lib/format";
import { navigate, useURLParams } from "@/lib/navigation";

const ALL_SOURCES = "__all__";

const ORDERS: Option<"asc" | "desc">[] = [
  { value: "desc", label: "newest first" },
  { value: "asc", label: "oldest first" },
];

function GroupRow({ g }: { g: ThreadGroup }) {
  const threaded = Boolean(g.thread_id);
  return (
    <Row
      target={
        threaded
          ? { kind: "thread", source: g.source, threadId: g.thread_id }
          : { kind: "message", id: g.last_ref }
      }
    >
      <div className="flex items-baseline gap-2">
        <SourceBadge source={g.source} />
        <span className="truncate text-sm font-semibold">
          {threaded
            ? threadTitle(g.thread_id, g.subject, g.members)
            : g.subject || g.sender || "Untitled"}
        </span>
        {threaded && g.n > 1 && (
          <Badge variant="secondary" className="h-4 shrink-0 gap-1 px-1.5 text-[10px] font-medium">
            <MessagesSquare className="size-2.5" />
            {g.n} matching messages
          </Badge>
        )}
        <span className="ml-auto shrink-0 text-xs text-muted-foreground/70 tabular-nums">
          {fmtDate(g.last_at)}
        </span>
      </div>
      <div className="mt-0.5 line-clamp-2 text-[13px] text-muted-foreground">
        {threaded && g.sender ? (
          <span className="text-muted-foreground/70">{g.sender.replace(/<.*/, "").trim()}: </span>
        ) : null}
        {g.preview}
      </div>
    </Row>
  );
}

const firstPage: string | undefined = undefined;

export function BrowseView() {
  const stats = useStats().data ?? [];
  const chosen = useURLParams().get("browseSource") || ALL_SOURCES;
  const source = chosen === ALL_SOURCES ? undefined : chosen;
  const [order, setOrder] = useState<"asc" | "desc">("desc");
  const [mailbox, setMailbox] = useState<{ source?: string; id?: number }>({});
  const mailbox_id = mailbox.source === source ? mailbox.id : undefined;

  const query = useInfiniteQuery({
    queryKey: ["browse", source, order, mailbox_id],
    initialPageParam: firstPage,
    queryFn: ({ pageParam }) => browseThreads({ source, mailbox_id }, order, pageParam),
    getNextPageParam: (last) => (last.length === PAGE_SIZE ? last.at(-1)?.last_ref : undefined),
    select: flatten,
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 gap-2 px-3 pt-3 pb-2">
        <Choice
          size="sm"
          className="flex-1 text-xs"
          label="Source"
          value={chosen}
          onChange={(next) => navigate((params) => params.set("browseSource", next))}
          options={[
            { value: ALL_SOURCES, label: "all sources" },
            ...stats.map((s) => ({ value: s.source, label: s.source })),
          ]}
        />
        <Choice
          size="sm"
          className="flex-1 text-xs"
          label="Order"
          value={order}
          onChange={setOrder}
          options={ORDERS}
        />
      </div>
      <div className="px-3 pb-2">
        <MailboxSelect
          source={source}
          value={mailbox_id}
          onChange={(id) => setMailbox({ source, id })}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        <PagedList query={query} rows={query.data}>
          {(g) => (
            <GroupRow
              key={JSON.stringify([g.source, g.thread_id, g.thread_id ? null : g.last_ref])}
              g={g}
            />
          )}
        </PagedList>
      </div>
    </div>
  );
}
