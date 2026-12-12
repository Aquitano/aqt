import { SearchQuery } from "@aqt/turnstash-api";
import { Button } from "@aqt/ui/components/button";
import { Checkbox } from "@aqt/ui/components/checkbox";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@aqt/ui/components/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@aqt/ui/components/input-group";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Schema } from "effect";
import { ChevronLeftIcon, ChevronRightIcon, SearchIcon, SearchXIcon, XIcon } from "lucide-react";
import { useRef } from "react";

import { Async } from "../components/Async";
import { FilterSelect } from "../components/FilterSelect";
import { Page } from "../components/Page";
import { SearchResults } from "../components/SearchResults";
import { Segmented } from "../components/Segmented";
import { FilterBar, ProjectFilter, useFilters } from "../filters";
import { int, shortId } from "../format";
import { periodRange } from "../period";
import { isProvider } from "../providers";
import { rangeFilter, searchQuery } from "../queries";
import { roles, type SearchState } from "../search-state";

const resultLimit = 50;
const validTerm = Schema.is(SearchQuery.fields.q);

export const SearchPage = () => {
  const state: SearchState = useSearch({ from: "/search" });
  const navigate = useNavigate({ from: "/search" });
  const {
    q: term = "",
    period = "all",
    provider,
    projectKey,
    role,
    machineId,
    conversationId,
    order,
    group,
    cursor,
  } = state;
  const { today } = useFilters();
  const textInput = useRef<HTMLInputElement>(null);
  const update = (patch: Partial<SearchState>) =>
    void navigate({
      to: "/search",
      search: { ...state, cursor: undefined, hit: undefined, ...patch },
    });
  const clear = () => void navigate({ to: "/search", search: { q: term, order, group } });
  const query: SearchQuery = {
    q: term,
    ...rangeFilter(periodRange(period, today)),
    ...(provider === undefined ? {} : { provider }),
    ...(projectKey === undefined ? {} : { projectKey }),
    ...(role === undefined ? {} : { role }),
    ...(machineId === undefined ? {} : { machineId }),
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(order === undefined ? {} : { order }),
    ...(group === undefined ? {} : { group }),
    ...(cursor === undefined ? {} : { cursor }),
    limit: resultLimit,
  };
  const results = useQuery({ ...searchQuery(query), enabled: validTerm(term) });
  const filtered =
    period !== "all" ||
    provider !== undefined ||
    projectKey !== undefined ||
    role !== undefined ||
    machineId !== undefined ||
    conversationId !== undefined;
  const offset = Number(cursor ?? 0);
  const back = () =>
    update({ cursor: offset <= resultLimit ? undefined : String(offset - resultLimit) });

  return (
    <Page>
      <FilterBar
        title="Search"
        note="Find messages, commands, file paths and tool output across your archive."
        selection={{
          period,
          provider: provider ?? null,
          machineId: machineId ?? null,
          setPeriod: (value) => update({ period: value }),
          setProvider: (value) => update({ provider: isProvider(value) ? value : undefined }),
          setMachineId: (value) => update({ machineId: value ?? undefined }),
        }}
        search={
          <form
            role="search"
            className="w-full"
            onSubmit={(event) => {
              event.preventDefault();
              update({ q: textInput.current?.value.trim() || undefined });
            }}
          >
            <InputGroup className="h-11 bg-card">
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
              <InputGroupInput
                key={term}
                aria-label="Search words"
                maxLength={1024}
                placeholder={
                  conversationId ? "Search this conversation" : "Search every transcript"
                }
                ref={textInput}
                name="q"
                defaultValue={term}
              />
              <InputGroupAddon align="inline-end">
                {term && (
                  <InputGroupButton
                    size="icon-xs"
                    type="button"
                    aria-label="Clear search"
                    onClick={() => update({ q: undefined })}
                  >
                    <XIcon />
                  </InputGroupButton>
                )}
                <InputGroupButton type="submit" variant="default" size="sm">
                  Search
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
          </form>
        }
      >
        <ProjectFilter
          range={null}
          value={projectKey ?? null}
          onChange={(value) => update({ projectKey: value ?? undefined })}
        />
        <FilterSelect
          label="Message role"
          anyLabel="All roles"
          className="w-32"
          value={role ?? null}
          options={roles.map((value) => ({ value, label: value }))}
          onChange={(value) => update({ role: roles.find((candidate) => candidate === value) })}
        />
        {filtered && (
          <Button variant="ghost" size="sm" onClick={clear}>
            Clear filters
          </Button>
        )}
      </FilterBar>
      {conversationId && (
        <div className="-mt-2 flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">Within conversation</span>
          <Link
            className="font-mono text-xs underline underline-offset-2"
            to="/conversations/$id"
            params={{ id: conversationId }}
            search={{}}
          >
            {shortId(conversationId, 12)}
          </Link>
          <Button size="xs" variant="outline" onClick={() => update({ conversationId: undefined })}>
            <XIcon /> All conversations
          </Button>
        </div>
      )}
      {!validTerm(term) ? (
        <Empty className="border border-dashed py-12">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SearchIcon />
            </EmptyMedia>
            <EmptyTitle>{term ? "Check the search text" : "Find a message"}</EmptyTitle>
            <EmptyDescription>
              {term
                ? "Use up to 1,024 characters. Wildcards (*) are unsupported."
                : "Use quotes for an exact phrase. Try a command, an error or a few words from your prompt."}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <div className="flex flex-wrap justify-center gap-2">
              {['"git diff"', '"type error"', "migration"].map((q) => (
                <Button key={q} variant="outline" size="sm" onClick={() => update({ q })}>
                  {q}
                </Button>
              ))}
            </div>
            <Link
              to="/conversations"
              className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              Find a conversation by title, branch or ID
            </Link>
          </EmptyContent>
        </Empty>
      ) : (
        <Async query={results}>
          {({ hits, nextCursor }) =>
            hits.length === 0 ? (
              <Empty className="border border-dashed">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <SearchXIcon />
                  </EmptyMedia>
                  <EmptyTitle>{offset ? "No more matches" : "No messages matched"}</EmptyTitle>
                  <EmptyDescription>Try fewer words or check your filters.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  {offset > 0 && (
                    <Button size="sm" variant="outline" onClick={back}>
                      Previous page
                    </Button>
                  )}
                  {filtered && (
                    <Button size="sm" variant="outline" onClick={clear}>
                      Search all time without filters
                    </Button>
                  )}
                  <Link
                    to="/conversations"
                    search={{ q: term }}
                    className="text-sm underline underline-offset-2"
                  >
                    Search titles and branches
                  </Link>
                </EmptyContent>
              </Empty>
            ) : (
              <div className="flex min-w-0 flex-col gap-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
                  <span role="status" className="mr-auto text-muted-foreground tabular-nums">
                    {offset > 0 ? `${int(offset + 1)}–` : ""}
                    {int(offset + hits.length)}
                    {nextCursor ? "+" : ""}{" "}
                    {group
                      ? hits.length === 1
                        ? "conversation"
                        : "conversations"
                      : hits.length === 1
                        ? "match"
                        : "matches"}
                  </span>
                  {(!conversationId || group === "session") && (
                    <label className="flex cursor-pointer items-center gap-2">
                      <Checkbox
                        checked={group === "session"}
                        onCheckedChange={(checked) =>
                          update({ group: checked ? "session" : undefined })
                        }
                      />{" "}
                      One per conversation
                    </label>
                  )}
                  <Segmented
                    label="Sort results"
                    options={[
                      { value: "relevance", label: "Best match" },
                      { value: "newest", label: "Newest" },
                      { value: "oldest", label: "Oldest" },
                    ]}
                    value={order ?? "relevance"}
                    onChange={(value) => update({ order: value })}
                  />
                </div>
                <SearchResults
                  hits={hits}
                  picked={state.hit}
                  onPick={(hit) =>
                    void navigate({
                      to: "/search",
                      replace: true,
                      resetScroll: false,
                      search: { ...state, hit },
                    })
                  }
                  term={term}
                  onFocus={
                    conversationId
                      ? undefined
                      : (id) => {
                          update({ conversationId: id, group: undefined });
                          textInput.current?.select();
                        }
                  }
                />
                {(offset > 0 || nextCursor) && (
                  <div className="flex justify-center gap-3">
                    <Button size="sm" variant="outline" disabled={!offset} onClick={back}>
                      <ChevronLeftIcon /> Previous
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!nextCursor}
                      onClick={() => update({ cursor: nextCursor ?? undefined })}
                    >
                      Next <ChevronRightIcon />
                    </Button>
                  </div>
                )}
              </div>
            )
          }
        </Async>
      )}
    </Page>
  );
};
