import { Button } from "@aqt/ui/components/button";
import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@aqt/ui/components/command";
import { Kbd } from "@aqt/ui/components/kbd";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRightIcon, SearchIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { dateTime } from "../format";
import { conversationPagesQuery } from "../queries";
import { Async } from "./Async";
import { conversationLabel } from "./ConversationsTable";
import { ProviderIcon } from "./ProviderIcon";

const ArchiveCommands = ({ close }: { readonly close: () => void }) => {
  const navigate = useNavigate();
  const [input, setInput] = useState("");
  const term = input.trim();
  const [q, setQ] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQ(term), 180);
    return () => window.clearTimeout(timer);
  }, [term]);
  const conversations = useInfiniteQuery(
    conversationPagesQuery(q ? { q, limit: 6 } : { limit: 6 }),
  );
  return (
    <Command shouldFilter={false} label="Search the archive" loop>
      <CommandInput
        value={input}
        onValueChange={setInput}
        maxLength={1024}
        placeholder="Find a thread, project, branch or message…"
      />
      <CommandList className="max-h-[min(60dvh,26rem)]">
        {term !== "" && (
          <CommandItem
            value="messages"
            onSelect={() => {
              close();
              void navigate({ to: "/search", search: { q: term } });
            }}
          >
            <SearchIcon />
            <span className="truncate">Search all messages for “{term}”</span>
            <ArrowUpRightIcon className="ml-auto" />
          </CommandItem>
        )}
        {term === q && (
          <Async query={conversations}>
            {({ pages }) => {
              const rows = pages[0]?.items ?? [];
              return rows.length === 0 ? (
                <p className="p-4 text-sm text-muted-foreground">
                  {q ? "No matching conversations." : "No conversations yet."}
                </p>
              ) : (
                <CommandGroup heading={q ? "Matching conversations" : "Recent conversations"}>
                  {rows.map((row) => (
                    <CommandItem
                      value={row.id}
                      key={row.id}
                      onSelect={() => {
                        close();
                        void navigate({
                          to: "/conversations/$id",
                          params: { id: row.id },
                          search: {},
                        });
                      }}
                    >
                      <ProviderIcon provider={row.provider} />
                      <div className="flex min-w-0 flex-col">
                        <span className="truncate font-medium">{conversationLabel(row)}</span>
                        <span className="truncate text-xs text-muted-foreground">
                          {[row.projectKey, row.gitBranch, dateTime(row.startedAt)]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                      </div>
                    </CommandItem>
                  ))}
                </CommandGroup>
              );
            }}
          </Async>
        )}
      </CommandList>
    </Command>
  );
};

export const QuickSearch = () => {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        setOpen((current) => !current);
      }
    };
    document.addEventListener("keydown", toggle);
    return () => document.removeEventListener("keydown", toggle);
  }, []);
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        aria-label="Quick search"
        aria-keyshortcuts="Meta+k Control+k"
        aria-haspopup="dialog"
        aria-expanded={open}
        className="text-muted-foreground max-sm:size-8 sm:ml-2 sm:w-64 sm:justify-start sm:rounded-lg sm:bg-muted/70"
        onClick={() => setOpen(true)}
      >
        <SearchIcon />
        <span className="max-sm:hidden">Find in archive</span>
        <Kbd className="ml-auto border bg-background max-sm:hidden">
          {/Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "") ? "⌘ K" : "Ctrl K"}
        </Kbd>
      </Button>
      <CommandDialog
        open={open}
        onOpenChange={setOpen}
        title="Find in archive"
        description="Jump to a conversation or search all messages."
        className="top-[12%] sm:max-w-xl"
      >
        {open && <ArchiveCommands close={() => setOpen(false)} />}
      </CommandDialog>
    </>
  );
};
