import { Alert, AlertDescription, AlertTitle } from "@aqt/ui/components/alert";
import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { Kbd } from "@aqt/ui/components/kbd";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Search as SearchIcon } from "lucide-react";
import { Fragment, useState, type RefObject } from "react";

import { Choice, type Option } from "@/components/form";
import { PagedList, Row } from "@/components/list";
import { MailboxSelect } from "@/components/mailbox-select";
import {
  browseThreads,
  find,
  PAGE_SIZE,
  useStats,
  type FilePlace,
  type SearchHit,
  type SearchParams,
  type SearchResult,
} from "@/lib/api";
import { fmtDate, Highlight, SourceBadge } from "@/lib/format";
import { getActivityRecord } from "@/lib/library-api";
import {
  navigate,
  readSearch,
  select,
  useURLParams,
  writeSearch,
  writeSelection,
  type Selection,
} from "@/lib/navigation";

const ATTACHMENT_FILTERS: Option<"any" | "true" | "false">[] = [
  { value: "any", label: "Any attachment status" },
  { value: "true", label: "Has attachments" },
  { value: "false", label: "No attachments" },
];

const MATCH_MODES: Option<SearchParams["match"]>[] = [
  { value: "best", label: "Best match" },
  { value: "all", label: "Every word" },
  { value: "any", label: "Any word" },
];

const emptySearch: SearchParams = { q: "", match: "best" };

// A search pages by offset; browsing continues after the last thread's ref.
interface PageCursor {
  offset: number;
  after?: string;
}
const firstPage: PageCursor = { offset: 0 };

// Typing a year passes through 0002, 0020 and 0202 before it reaches 2024.
const fullDate = /^[1-9]\d{3}-\d{2}-\d{2}$/;
const completeDate = (input: HTMLInputElement) =>
  !input.validity.badInput && (input.value === "" || fullDate.test(input.value));
const onlyFullDate = (value?: string) => (value && fullDate.test(value) ? value : undefined);

// targetOf is what opening a hit shows. A file only on disks has no bytes here
// to show, and activity opens its item, which getActivityRecord names.
function targetOf(hit: SearchHit): Selection {
  if (hit.kind === "file")
    return hit.blake3 && hit.places?.some((p) => p.kind !== "disk")
      ? { kind: "file", file: { blake3: hit.blake3, filename: hit.title } }
      : null;
  return hit.ref && hit.kind !== "activity" ? { kind: hit.kind, id: hit.ref } : null;
}

async function openActivity(ref: string) {
  const { item_id } = await getActivityRecord(ref);
  select({ kind: "item", id: item_id });
}

function placeLabel(place: FilePlace) {
  if (place.kind === "message") return `attached as ${place.name}`;
  if (place.kind === "library_file") return `library file ${place.name}`;
  const state = `${place.missing ? " (missing)" : ""}${place.previous ? " (earlier version)" : ""}`;
  return `${place.volume}:${place.path}${state}`;
}

function HitRow({ hit, query }: { hit: SearchHit; query?: string }) {
  const { ref, places = [] } = hit;
  const hiddenPlaces = (hit.place_count ?? places.length) - 2;
  return (
    <Row
      target={targetOf(hit)}
      {...(hit.kind === "activity" && ref && { onClick: () => void openActivity(ref) })}
    >
      <div className="flex items-baseline gap-2">
        {hit.source ? <SourceBadge source={hit.source} /> : null}
        <span className="shrink-0 text-xs text-muted-foreground">{hit.type || hit.kind}</span>
        <span className="truncate text-sm font-semibold">
          <Highlight text={hit.title || "Untitled"} query={query} />
        </span>
        {hit.at ? (
          <span className="ml-auto shrink-0 text-xs text-muted-foreground/70 tabular-nums">
            {fmtDate(hit.at)}
          </span>
        ) : null}
      </div>
      {hit.snippet ? (
        <div className="mt-0.5 line-clamp-2 text-[13px] text-muted-foreground">
          <Highlight text={hit.snippet} query={query} />
        </div>
      ) : null}
      {places.length > 0 ? (
        <div className="mt-0.5 truncate text-xs text-muted-foreground/70">
          {places.slice(0, 2).map(placeLabel).join(" · ")}
          {hiddenPlaces > 0 ? ` · ${hiddenPlaces} more` : ""}
        </div>
      ) : null}
    </Row>
  );
}

async function browseAsHits(
  { q: _q, match: _match, ...filters }: SearchParams,
  after?: string,
): Promise<SearchResult> {
  const groups = await browseThreads(filters, "desc", after);
  return {
    counts: [],
    coverage: [],
    hits: groups.map((group) => ({
      kind: "message",
      ref: group.last_ref,
      source: group.source,
      title: group.subject || group.sender,
      snippet: group.preview,
      at: group.last_at,
    })),
  };
}

export function SearchView({ searchRef }: { searchRef: RefObject<HTMLInputElement | null> }) {
  const stats = useStats().data ?? [];
  const params = readSearch(useURLParams());
  const paramsKey = JSON.stringify(params);
  const [form, setForm] = useState(params ?? emptySearch);
  const [formKey, setFormKey] = useState(paramsKey);
  if (formKey !== paramsKey) {
    setFormKey(paramsKey);
    setForm(params ?? emptySearch);
  }
  const edit = (patch: Partial<SearchParams>) => setForm((current) => ({ ...current, ...patch }));
  const submit = (patch: Partial<SearchParams> = {}) => {
    const next = { ...form, ...patch };
    setForm(next);
    navigate((url) => {
      writeSearch(url, {
        ...next,
        q: next.q.trim(),
        since: onlyFullDate(next.since),
        until: onlyFullDate(next.until),
      });
      writeSelection(url, null);
    });
  };
  const textFilter = (key: "from" | "to" | "person" | "subject", placeholder: string) => (
    <Input
      aria-label={placeholder}
      placeholder={placeholder}
      value={form[key] ?? ""}
      onChange={(event) => edit({ [key]: event.target.value || undefined })}
      className="h-8 min-w-24 flex-1 text-xs"
    />
  );
  const dateFilter = (key: "since" | "until") => (
    <Input
      type="date"
      aria-label={key}
      value={form[key] ?? ""}
      onChange={(event) =>
        (completeDate(event.target) ? submit : edit)({ [key]: event.target.value || undefined })
      }
      className="h-8 flex-1 text-xs [color-scheme:dark]"
    />
  );

  const query = useInfiniteQuery({
    queryKey: ["find", params],
    enabled: params !== null,
    initialPageParam: firstPage,
    queryFn: ({ pageParam }) => {
      const search = params ?? emptySearch;
      return search.q ? find(search, pageParam.offset) : browseAsHits(search, pageParam.after);
    },
    getNextPageParam: (last, pages) =>
      last.hits.length === PAGE_SIZE && pages.length * PAGE_SIZE <= 10000
        ? { offset: pages.length * PAGE_SIZE, after: last.hits.at(-1)?.ref }
        : undefined,
  });
  const hits = query.data?.pages.flatMap((page) => page.hits);
  const { coverage = [], counts = [] } = query.data?.pages[0] ?? {};

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <form
        className="shrink-0 space-y-2 px-3 pt-3 pb-2"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="relative">
          <SearchIcon className="absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground/60" />
          <Input
            ref={searchRef}
            value={form.q}
            onChange={(event) => edit({ q: event.target.value })}
            placeholder="Search messages, media, files and knowledge…"
            className="pr-8 pl-8"
            autoFocus
          />
          <Kbd className="absolute top-1/2 right-2.5 -translate-y-1/2">/</Kbd>
        </div>
        <div className="flex flex-wrap gap-2">
          <Input
            aria-label="Source"
            list="search-sources"
            placeholder="all sources"
            value={form.source ?? ""}
            onChange={(event) =>
              edit({ source: event.target.value || undefined, mailbox_id: undefined })
            }
            className="h-8 min-w-28 flex-1 text-xs"
          />
          <datalist id="search-sources">
            {stats.map((stat) => (
              <option key={stat.source} value={stat.source} />
            ))}
          </datalist>
          {textFilter("from", "sender")}
          {dateFilter("since")}
          {dateFilter("until")}
        </div>
        <MailboxSelect
          source={form.source}
          value={form.mailbox_id}
          onChange={(id) => submit({ mailbox_id: id })}
        />
        <div className="flex flex-wrap items-center gap-2">
          {textFilter("subject", "subject contains")}
          {textFilter("to", "recipient")}
          {textFilter("person", "contact name")}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Choice
            size="sm"
            className="text-xs"
            label="Attachment presence"
            value={
              form.has_attachment === undefined ? "any" : form.has_attachment ? "true" : "false"
            }
            onChange={(value) =>
              submit({ has_attachment: value === "any" ? undefined : value === "true" })
            }
            options={ATTACHMENT_FILTERS}
          />
          <Choice
            size="sm"
            className="text-xs"
            label="Match mode"
            value={form.match}
            onChange={(match) => submit({ match })}
            options={MATCH_MODES}
          />
          <Button type="submit" size="sm" className="ml-auto">
            Search
          </Button>
        </div>
        {params && !params.q && (
          <p className="text-xs text-muted-foreground">
            Matching conversations, newest first. Open one to read the full conversation.
          </p>
        )}
      </form>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {coverage.length > 0 && (
          <Alert className="my-2">
            <AlertTitle>Search coverage</AlertTitle>
            <AlertDescription>
              {coverage.map((note) => (
                <p key={note}>{note}</p>
              ))}
            </AlertDescription>
          </Alert>
        )}
        {counts.length > 0 && (
          <p className="px-3 py-2 text-xs text-muted-foreground">
            {counts.map((count) => `${count.matches} ${count.kind}`).join(" · ")}
          </p>
        )}
        <PagedList
          query={query}
          rows={hits}
          empty={
            <div className="py-12 text-center text-sm text-muted-foreground">
              No matching records in the available sources. Coverage gaps remain unknown.
            </div>
          }
        >
          {(hit, index) => (
            <Fragment key={`${hit.kind}:${hit.ref ?? index}`}>
              {hit.partial && !hits?.[index - 1]?.partial && (
                <p className="px-3 pt-3 pb-1 text-xs text-muted-foreground">
                  Only some of the words
                </p>
              )}
              <HitRow hit={hit} query={params?.q} />
            </Fragment>
          )}
        </PagedList>
      </div>
    </div>
  );
}
