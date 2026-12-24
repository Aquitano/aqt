import { Button } from "@aqt/ui/components/button";
import { Tabs, TabsList, TabsTrigger } from "@aqt/ui/components/tabs";
import { cn } from "@aqt/ui/lib/utils";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ArrowLeft, Landmark } from "lucide-react";
import { useEffect, useRef } from "react";

import { DetailPane } from "@/components/detail-pane";
import { useStats } from "@/lib/api";
import {
  isView,
  navigate,
  readSelection,
  replacingHistoryDuring,
  select,
  useURLParams,
  writeSelection,
  type View,
} from "@/lib/navigation";
import { AttachmentsView } from "@/views/attachments";
import { BrowseView } from "@/views/browse";
import { ContactsView } from "@/views/contacts";
import { ImportsView } from "@/views/imports";
import { ActivityView, CollectionsView, LibraryView, MediaFilesView } from "@/views/library";
import { SearchView } from "@/views/search";
import { StatsView } from "@/views/stats";

const client = new QueryClient({
  defaultOptions: { queries: { staleTime: 60_000, retry: 1, refetchOnWindowFocus: false } },
});

function setView(view: View) {
  navigate((params) => {
    params.set("view", view);
    writeSelection(params, null);
  });
}

function ViewTabs({
  className,
  value,
  tabs,
}: {
  className: string;
  value: View;
  tabs: { value: View; label: string }[];
}) {
  return (
    <Tabs
      className={className}
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string" && isView(next)) setView(next);
      }}
    >
      <TabsList className="w-max">
        {tabs.map((tab) => (
          <TabsTrigger key={tab.value} value={tab.value}>
            {tab.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

function Shell() {
  const url = useURLParams();
  const requestedView =
    url.get("view") || (url.has("message") || url.has("q") ? "search" : "library");
  const view = isView(requestedView) ? requestedView : "search";
  const selection = readSelection(url);
  const searchRef = useRef<HTMLInputElement>(null);
  const rowRef = useRef<HTMLButtonElement>(null);

  const stats = useStats();
  const total = stats.data?.reduce((sum, source) => sum + source.messages, 0);

  // Global keys: "/" focuses search, arrows (or j/k) walk the list pane.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      const field =
        target !== null &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
          ? target
          : null;
      if (e.key === "/" && field === null) {
        e.preventDefault();
        setView("search");
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      const down = e.key === "ArrowDown" || (e.key === "j" && field === null);
      const up = e.key === "ArrowUp" || (e.key === "k" && field === null);
      if (!down && !up) return;
      if (field !== null && field !== searchRef.current) return;
      if (target?.closest('[role="combobox"], [role="listbox"], [role="option"]')) return;
      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-row]"));
      if (!rows.length) return;
      const cursor = rows.findIndex(
        (row) => row === rowRef.current && row.dataset.selected !== undefined,
      );
      const cur = cursor >= 0 ? cursor : rows.findIndex((r) => r.dataset.selected !== undefined);
      const next = rows[Math.min(rows.length - 1, Math.max(0, cur + (down ? 1 : -1)))];
      if (!next) return;
      e.preventDefault();
      rowRef.current = next;
      replacingHistoryDuring(() => next.click());
      next.scrollIntoView({ block: "nearest" });
    };
    const onClick = (event: MouseEvent) => {
      if (event.target instanceof Element) {
        const row = event.target.closest<HTMLButtonElement>("button[data-row]");
        if (row) rowRef.current = row;
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, []);

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
      <header className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-2 border-b bg-card px-4 py-3">
        <h1 className="flex shrink-0 items-center gap-2 text-sm font-semibold tracking-wide">
          <Landmark className="size-4 text-primary" />
          <span>aqt-bank</span>
        </h1>
        <div className="order-3 min-w-0 basis-full overflow-x-auto lg:order-none lg:flex-1 lg:basis-auto">
          <ViewTabs
            className="w-max"
            value={view === "attachments" ? "media-files" : view}
            tabs={[
              { value: "library", label: "Library" },
              { value: "activity", label: "Activity" },
              { value: "collections", label: "Collections" },
              { value: "search", label: "Search" },
              { value: "browse", label: "Messages" },
              { value: "media-files", label: "Files" },
              { value: "contacts", label: "Contacts" },
              { value: "imports", label: "Imports" },
              { value: "stats", label: "Sources" },
            ]}
          />
        </div>
        <div className="ml-auto text-xs text-muted-foreground tabular-nums">
          {stats.isError
            ? "Archive unavailable"
            : total
              ? `${total.toLocaleString("en")} messages`
              : ""}
        </div>
      </header>

      {view === "imports" ? (
        <ImportsView />
      ) : view === "stats" ? (
        <main className="min-h-0 flex-1 overflow-y-auto">
          <StatsView />
        </main>
      ) : (
        <main className="flex min-h-0 flex-1">
          <div
            className={cn(
              "min-h-0 w-full flex-col border-r md:flex md:w-[44%] md:max-w-[560px] md:min-w-[320px]",
              selection ? "hidden" : "flex",
            )}
          >
            {(view === "attachments" || view === "media-files") && (
              <ViewTabs
                className="shrink-0 px-4 pt-4"
                value={view}
                tabs={[
                  { value: "media-files", label: "Library files" },
                  { value: "attachments", label: "Message attachments" },
                ]}
              />
            )}
            {view === "library" && <LibraryView />}
            {view === "activity" && <ActivityView />}
            {view === "collections" && <CollectionsView />}
            {view === "media-files" && <MediaFilesView />}
            {view === "attachments" && <AttachmentsView />}
            {view === "search" && <SearchView searchRef={searchRef} />}
            {view === "browse" && <BrowseView />}
            {view === "contacts" && <ContactsView />}
          </div>
          <div
            className={cn(
              "min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex",
              selection ? "flex" : "hidden",
            )}
          >
            <div className="shrink-0 border-b p-2 md:hidden">
              <Button variant="ghost" size="sm" onClick={() => select(null)}>
                <ArrowLeft data-icon="inline-start" />
                Back to results
              </Button>
            </div>
            <div className="min-h-0 flex-1">
              <DetailPane selection={selection} />
            </div>
          </div>
        </main>
      )}
    </div>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={client}>
      <Shell />
    </QueryClientProvider>
  );
}
