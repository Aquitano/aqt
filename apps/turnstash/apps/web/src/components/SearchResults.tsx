import type { MessageView, SearchHit } from "@aqt/turnstash-api";
import { Button } from "@aqt/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { ArrowUpRightIcon, ChevronDownIcon, SearchIcon, TerminalIcon } from "lucide-react";
import { useRef, useSyncExternalStore } from "react";

import { dateTime, shortId } from "../format";
import { messageContextQuery } from "../queries";
import { Async } from "./Async";
import { CopyField } from "./CopyField";
import { HighlightedText } from "./HighlightedText";
import { ProviderBadge } from "./ProviderBadge";
import { surface } from "./Section";
import { Snippet } from "./Snippet";

const splitView = "(min-width: 64rem)";
const subscribe = (update: () => void) => {
  const size = window.matchMedia(splitView);
  size.addEventListener("change", update);
  return () => size.removeEventListener("change", update);
};

const revealHit = (item: HTMLLIElement | null) => item?.scrollIntoView({ block: "start" });

const titleOf = (hit: SearchHit) => hit.title ?? hit.projectKey ?? shortId(hit.conversationId, 12);

const excerpt = (message: MessageView, tools: ReadonlyMap<string, string>) =>
  message.parts
    .map((part) => {
      if (part.type === "text") return part.text.trim();
      if (part.type === "image") return "[Image]";
      if (part.type === "tool_call") return part.name;
      if (part.type === "tool_result")
        return `${tools.get(part.toolKey) ?? "Tool"} ${part.isError ? "failed" : "result"}`;
      return "";
    })
    .filter(Boolean)
    .join(" · ");

const Context = ({
  hit,
  term,
  focus,
}: {
  readonly hit: SearchHit;
  readonly term: string;
  readonly focus: (() => void) | undefined;
}) => {
  const context = useQuery(messageContextQuery(hit.conversationId, hit.messageKey));
  return (
    <aside
      aria-label="Conversation context"
      className={cn(
        surface,
        "flex flex-col overflow-hidden max-lg:my-2 lg:sticky lg:top-16 lg:max-h-[calc(100dvh-5rem)]",
      )}
    >
      <div className="flex flex-col gap-2 border-b p-4">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <ProviderBadge provider={hit.provider} />
          <span className="truncate">{hit.projectKey}</span>
        </div>
        <h2 className="line-clamp-2 text-base font-semibold tracking-tight wrap-anywhere">
          {titleOf(hit)}
        </h2>
        <div className="flex flex-wrap gap-1">
          <Button
            size="sm"
            nativeButton={false}
            render={
              <Link
                to="/conversations/$id"
                params={{ id: hit.conversationId }}
                search={{ message: hit.messageKey, q: term }}
              />
            }
          >
            Open conversation <ArrowUpRightIcon />
          </Button>
          {focus && (
            <Button size="sm" variant="ghost" onClick={focus}>
              <SearchIcon /> Search here
            </Button>
          )}
        </div>
      </div>
      <div className="min-h-24 overflow-y-auto overscroll-contain p-2 max-lg:max-h-96">
        <Async query={context}>
          {({ items, toolExecutions }) => {
            const tools = new Map(toolExecutions.map((tool) => [tool.toolKey, tool.name]));
            return items.map((message) => {
              const matched = message.messageKey === hit.messageKey;
              const text = excerpt(message, tools);
              if (!text && !matched) return null;
              return (
                <div
                  key={message.id}
                  ref={
                    matched
                      ? (node) => {
                          const panel = node?.parentElement;
                          if (node && panel) {
                            panel.scrollTop +=
                              node.getBoundingClientRect().top -
                              panel.getBoundingClientRect().top -
                              (panel.clientHeight - node.clientHeight) / 2;
                          }
                        }
                      : undefined
                  }
                  className={cn(
                    "rounded-lg px-3 py-2.5 text-[13px]",
                    matched && "bg-primary/7 ring-1 ring-primary/25 ring-inset",
                  )}
                >
                  <div className="mb-1 flex items-baseline gap-2 text-xs">
                    <span className="font-semibold capitalize">{message.role}</span>
                    {matched && <span className="font-medium text-primary">Match</span>}
                    <span className="ml-auto text-muted-foreground tabular-nums">
                      {dateTime(message.createdAt)}
                    </span>
                  </div>
                  {matched ? (
                    <div className="**:text-foreground">
                      <Snippet text={hit.snippet} />
                    </div>
                  ) : (
                    <p className="line-clamp-3 wrap-anywhere whitespace-pre-wrap text-muted-foreground [&_mark]:rounded-sm [&_mark]:bg-primary/15 [&_mark]:text-foreground">
                      <HighlightedText text={text.slice(0, 600)} query={term} />
                    </p>
                  )}
                </div>
              );
            });
          }}
        </Async>
      </div>
      <details className="group border-t px-4 py-3">
        <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-muted-foreground hover:text-foreground">
          <TerminalIcon className="size-4" /> Read this context with the CLI
          <ChevronDownIcon className="ml-auto size-4 group-open:rotate-180" />
        </summary>
        <div className="mt-2">
          <CopyField
            label="CLI command"
            text={`turnstash sessions messages ${hit.conversationId} --around ${hit.seq} --limit 7 --compact --json`}
          />
        </div>
      </details>
    </aside>
  );
};

export const SearchResults = ({
  hits,
  term,
  picked,
  onPick,
  onFocus,
}: {
  readonly hits: ReadonlyArray<SearchHit>;
  readonly picked: string | undefined;
  readonly onPick: (id: string | undefined) => void;
  readonly term: string;
  readonly onFocus: ((id: string) => void) | undefined;
}) => {
  const split = useSyncExternalStore(
    subscribe,
    () => window.matchMedia(splitView).matches,
    () => false,
  );
  const list = useRef<HTMLOListElement>(null);
  const current = hits.find((hit) => hit.messageId === picked) ?? (split ? hits[0] : undefined);
  const context = current && (
    <Context
      key={current.messageId}
      hit={current}
      term={term}
      focus={onFocus && (() => onFocus(current.conversationId))}
    />
  );
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
      <ol ref={list} aria-label="Search matches" className={cn(surface, "divide-y px-1.5")}>
        {hits.map((hit, index) => {
          const selected = current?.messageId === hit.messageId;
          return (
            <li
              key={hit.messageId}
              ref={!split && selected ? revealHit : undefined}
              className="relative min-w-0 scroll-mt-14 py-1.5"
            >
              <button
                type="button"
                aria-pressed={selected}
                onClick={() => onPick(!split && selected ? undefined : hit.messageId)}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  const next = index + (event.key === "ArrowDown" ? 1 : -1);
                  const match = hits[next];
                  if (!match) return;
                  onPick(match.messageId);
                  list.current?.children[next]?.querySelector("button")?.focus();
                }}
                className="flex w-full cursor-pointer flex-col gap-1.5 rounded-lg px-3 py-3 text-left text-sm outline-none hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-primary/7 aria-pressed:ring-1 aria-pressed:ring-primary/25 aria-pressed:ring-inset"
              >
                <span className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 pr-6 text-xs text-muted-foreground">
                  <ProviderBadge provider={hit.provider} />
                  <span className="capitalize">{hit.role}</span>
                  <span className="ml-auto tabular-nums">{dateTime(hit.createdAt)}</span>
                </span>
                <span className="w-full truncate font-semibold">{titleOf(hit)}</span>
                <Snippet text={hit.snippet} />
              </button>
              <Link
                to="/conversations/$id"
                params={{ id: hit.conversationId }}
                search={{ message: hit.messageKey, q: term }}
                aria-label={`Open ${titleOf(hit)} at message ${hit.seq}`}
                title="Open conversation at this message"
                className="absolute top-2.5 right-1 flex size-8 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowUpRightIcon className="size-3.5" />
              </Link>
              {!split && selected && context}
            </li>
          );
        })}
      </ol>
      {split && context}
    </div>
  );
};
