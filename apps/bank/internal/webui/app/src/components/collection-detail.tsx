import { Button } from "@aqt/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@aqt/ui/components/card";
import { FieldGroup } from "@aqt/ui/components/field";
import { Input } from "@aqt/ui/components/input";
import { Spinner } from "@aqt/ui/components/spinner";
import { Textarea } from "@aqt/ui/components/textarea";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Copy, Plus, X, type LucideIcon } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { DetailHeader, DetailPage } from "@/components/detail-page";
import { DraftFooter } from "@/components/draft-footer";
import { FormField, formValues } from "@/components/form";
import { ErrorNotice, recordedDate } from "@/components/library-common";
import { PagedList, useOffsetPages } from "@/components/list";
import { PAGE_SIZE, RequestError } from "@/lib/api";
import { appendEntry, moveEntry } from "@/lib/collection-entries";
import { keepLatest, useDraft } from "@/lib/draft";
import {
  createCollection,
  getCollection,
  getCollectionSnapshots,
  getCollectionSnapshot,
  getItemSummaries,
  getItems,
  saveCollection,
  type Collection,
  type CollectionEntry,
  type SnapshotSummary,
} from "@/lib/library-api";
import { select } from "@/lib/navigation";

function useEntryTitles(entries: CollectionEntry[]) {
  const ids = [...new Set(entries.map((entry) => entry.item_id))];
  const batches: string[][] = [];
  for (let offset = 0; offset < ids.length; offset += PAGE_SIZE)
    batches.push(ids.slice(offset, offset + PAGE_SIZE));
  const queries = useQueries({
    queries: batches.map((batch) => ({
      queryKey: ["library", "item-summaries", batch],
      queryFn: () => getItemSummaries(batch),
    })),
  });
  return {
    items: new Map(queries.flatMap((query) => query.data ?? []).map((item) => [item.id, item])),
    pending: queries.some((query) => query.isPending),
    error: queries.find((query) => query.isError)?.error,
  };
}

interface EntryListRow {
  key: string | number;
  number: number;
  entry: CollectionEntry;
}
/** Numbered collection entries by title, fetched for the rows on screen. */

function EntryList({
  rows,
  renderActions,
}: {
  rows: EntryListRow[];
  renderActions?: (row: EntryListRow) => ReactNode;
}) {
  const titles = useEntryTitles(rows.map(({ entry }) => entry));
  return (
    <>
      <ol className="flex flex-col gap-2">
        {rows.map((row) => {
          const id = row.entry.item_id;
          const item = titles.items.get(id);
          return (
            <li key={row.key} className="flex items-center gap-2 rounded-lg border p-2">
              <span className="w-7 shrink-0 text-center text-xs text-muted-foreground tabular-nums">
                {row.number}
              </span>
              <button
                type="button"
                onClick={() => select({ kind: "item", id })}
                className="min-w-0 flex-1 text-left text-sm hover:underline"
              >
                <span className="line-clamp-2">
                  {item?.title ?? (titles.pending ? "Loading title…" : `Unavailable item: ${id}`)}
                </span>
                {item && (
                  <span className="text-xs text-muted-foreground">
                    {item.kind} · {item.source || "Source unknown"}
                  </span>
                )}
              </button>
              {renderActions && <div className="flex shrink-0 gap-1">{renderActions(row)}</div>}
            </li>
          );
        })}
      </ol>
      {titles.error && <ErrorNotice error={titles.error} />}
    </>
  );
}

function EntryButton({
  icon: Icon,
  ...button
}: {
  icon: LucideIcon;
  "aria-label": string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button type="button" variant="ghost" size="icon-sm" {...button}>
      <Icon />
    </Button>
  );
}

function collectionValues(collection: Collection) {
  return {
    title: collection.title,
    description: collection.description,
    entries: (collection.snapshot?.entries ?? [])
      .toSorted((a, b) => a.position - b.position)
      .map((entry) => ({ entry, key: `${entry.position}:${entry.item_id}` })),
  };
}
type EntryRow = ReturnType<typeof collectionValues>["entries"][number];

function CollectionEditor({ collection }: { collection: Collection }) {
  const client = useQueryClient();
  const initial = useMemo(() => collectionValues(collection), [collection]);
  const draft = useDraft("collection", collection.id, initial, collection.revision);
  const { title, description, entries } = draft.value;
  const queryKey = ["library", "collection", collection.id];
  function setEntries(update: (current: EntryRow[]) => EntryRow[]) {
    draft.setValue((current) => ({ ...current, entries: update(current.entries) }));
  }
  const [search, setSearch] = useState("");
  const [visible, setVisible] = useState(50);
  const [entryStart, setEntryStart] = useState(0);
  const start = Math.min(entryStart, Math.max(0, entries.length - visible));
  const items = useQuery({
    queryKey: ["library", "item-search", search],
    queryFn: () => getItems({ q: search }),
    enabled: search.length > 0,
  });
  const mutation = useMutation({
    mutationFn: (submitted: ReturnType<typeof collectionValues>) =>
      saveCollection(collection.id, {
        expected_revision: draft.revision,
        title: submitted.title.trim(),
        description: submitted.description,
        entries: submitted.entries.map(({ entry }, position) => ({ ...entry, position })),
      }),
    onSuccess: async (updated, submitted) => {
      draft.acceptSaved(collectionValues(updated), updated.revision, submitted);
      client.setQueryData<Collection>(queryKey, (current) => keepLatest(current, updated));
      await client.invalidateQueries({ queryKey: ["library", "collections"] });
      await client.invalidateQueries({ queryKey: ["library", "snapshots", collection.id] });
      await client.invalidateQueries({ queryKey: ["find"] });
    },
    onError: (error) => {
      if (error instanceof RequestError && error.status === 409)
        void client.invalidateQueries({ queryKey });
    },
  });
  function move(index: number, direction: number) {
    const next = moveEntry(entries, index, direction, start + visible);
    const nextStart = Math.min(start, Math.max(0, index + direction));
    setEntries(() => next.entries);
    setEntryStart(nextStart);
    setVisible(next.visible - nextStart);
  }
  return (
    <div className="flex flex-col gap-5">
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!draft.newer) mutation.mutate(draft.value);
        }}
      >
        <FieldGroup className="gap-4">
          <FormField label="Name">
            {(id) => (
              <Input
                id={id}
                required
                value={title}
                onChange={(event) =>
                  draft.setValue((current) => ({ ...current, title: event.target.value }))
                }
              />
            )}
          </FormField>
          <FormField label="Description">
            {(id) => (
              <Textarea
                id={id}
                value={description}
                onChange={(event) =>
                  draft.setValue((current) => ({ ...current, description: event.target.value }))
                }
              />
            )}
          </FormField>
        </FieldGroup>
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-medium">{entries.length} entries</h3>
          <p className="text-xs text-muted-foreground">Repeated items are preserved.</p>
        </div>
        {start > 0 && (
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              Showing entries {start + 1} through {Math.min(start + visible, entries.length)}.
            </p>
            <Button type="button" variant="outline" onClick={() => setEntryStart(0)}>
              Show first entries
            </Button>
          </div>
        )}
        <EntryList
          rows={entries.slice(start, start + visible).map(({ key, entry }, index) => ({
            key,
            entry,
            number: start + index + 1,
          }))}
          renderActions={({ key, number }) => (
            <>
              <EntryButton
                icon={ArrowUp}
                aria-label={`Move entry ${number} up`}
                disabled={number === 1}
                onClick={() => move(number - 1, -1)}
              />
              <EntryButton
                icon={ArrowDown}
                aria-label={`Move entry ${number} down`}
                disabled={number === entries.length}
                onClick={() => move(number - 1, 1)}
              />
              <EntryButton
                icon={X}
                aria-label={`Remove entry ${number}`}
                onClick={() => setEntries((current) => current.filter((row) => row.key !== key))}
              />
            </>
          )}
        />
        {entries.length > start + visible && (
          <Button type="button" variant="outline" onClick={() => setVisible(visible + 50)}>
            Show more entries
          </Button>
        )}
        <DraftFooter
          draft={draft}
          mutation={mutation}
          queryKey={queryKey}
          label="Save collection"
          disabled={!title.trim()}
        >
          <p className="font-medium">{collection.title}</p>
          <p className="whitespace-pre-wrap">{collection.description || "No description"}</p>
          <SnapshotEntries entries={collection.snapshot?.entries ?? []} />
        </DraftFooter>
      </form>
      <Card>
        <CardHeader>
          <CardTitle>Add an item</CardTitle>
          <CardDescription>
            Search your library. Adding the same item again creates another entry.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setSearch(formValues(event.currentTarget)("q"));
            }}
          >
            <Input name="q" aria-label="Find an item to add" placeholder="Title or creator" />
            <Button variant="outline" type="submit">
              Find
            </Button>
          </form>
          {items.isFetching && <Spinner />}
          {items.isError && <ErrorNotice error={items.error} />}
          {items.data?.slice(0, 20).map((item) => (
            <Button
              key={item.id}
              type="button"
              variant="outline"
              className="h-auto justify-start whitespace-normal"
              onClick={() => {
                const next = appendEntry(
                  entries,
                  {
                    key: crypto.randomUUID(),
                    entry: {
                      item_id: item.id,
                      position: entries.length,
                      external_id: "",
                      added: { value: new Date().toISOString(), precision: "instant" },
                    },
                  },
                  visible,
                );
                setEntries(() => next.entries);
                setVisible(next.visible);
                setEntryStart(next.start);
              }}
            >
              <Plus data-icon="inline-start" />
              <span className="min-w-0 text-left">
                {item.title}
                <span className="ml-2 text-xs text-muted-foreground">{item.kind}</span>
              </span>
            </Button>
          ))}
          {items.data?.length === 0 && (
            <p className="text-sm text-muted-foreground">
              No matching items. Add the title to your Library first.
            </p>
          )}
          {(items.data?.length ?? 0) > 20 && (
            <p className="text-xs text-muted-foreground">
              Showing the first 20 matches. Narrow the search to find another title.
            </p>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function SnapshotEntries({ entries }: { entries: CollectionEntry[] }) {
  const [visible, setVisible] = useState(50);
  const rows = entries.toSorted((a, b) => a.position - b.position).slice(0, visible);
  return (
    <>
      <EntryList
        rows={rows.map((entry) => ({ key: entry.position, number: entry.position + 1, entry }))}
      />
      {entries.length > visible && (
        <Button type="button" variant="outline" onClick={() => setVisible(visible + 50)}>
          Show more entries
        </Button>
      )}
    </>
  );
}

function HistoricalSnapshot({
  collectionId,
  snapshot,
}: {
  collectionId: string;
  snapshot: SnapshotSummary;
}) {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["library", "snapshot", collectionId, snapshot.id],
    queryFn: () => getCollectionSnapshot(collectionId, snapshot.id),
    enabled: open,
  });
  return (
    <details
      className="rounded-lg border p-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-xs text-muted-foreground">
        {recordedDate(snapshot.captured)} · {snapshot.completeness} · {snapshot.entry_count} entries
      </summary>
      {open && (
        <div className="mt-3 flex flex-col gap-3">
          {query.isPending && <Spinner />}
          {query.isError && <ErrorNotice error={query.error} />}
          {query.data && <SnapshotEntries entries={query.data.entries ?? []} />}
        </div>
      )}
    </details>
  );
}

function SnapshotHistory({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  const history = useOffsetPages(
    ["library", "snapshots", id],
    (offset) => getCollectionSnapshots(id, offset),
    open,
  );
  return (
    <details
      className="rounded-lg border p-4"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-sm font-medium">Snapshot history</summary>
      <div className="mt-4 flex flex-col gap-3">
        <PagedList
          query={history}
          rows={history.data}
          loading={<Spinner />}
          empty={
            <p className="text-sm text-muted-foreground">No earlier snapshots are available.</p>
          }
          more="Load more snapshots"
        >
          {(snapshot) => (
            <HistoricalSnapshot key={snapshot.id} collectionId={id} snapshot={snapshot} />
          )}
        </PagedList>
      </div>
    </details>
  );
}

function ImportedCollection({ collection }: { collection: Collection }) {
  const client = useQueryClient();
  const entries = collection.snapshot?.entries ?? [];
  const copy = useMutation({
    mutationFn: () =>
      createCollection(
        {
          title: `${collection.title} (copy)`,
          kind: collection.kind,
          description: collection.description,
        },
        entries,
      ),
    onSuccess: async ({ id }) => {
      await client.invalidateQueries({ queryKey: ["library", "collections"] });
      select({ kind: "collection", id });
    },
  });
  return (
    <>
      <p className="text-sm whitespace-pre-wrap text-muted-foreground">{collection.description}</p>
      <p className="text-sm text-muted-foreground">
        This is a preserved source snapshot. Make a personal copy to edit its name, order or
        entries.
      </p>
      <Button
        className="self-start"
        variant="outline"
        disabled={copy.isPending}
        onClick={() => copy.mutate()}
      >
        <Copy data-icon="inline-start" />
        {copy.isPending ? "Copying…" : "Make editable copy"}
      </Button>
      {copy.isError && <ErrorNotice error={copy.error} />}
      <SnapshotEntries entries={entries} />
    </>
  );
}
export function CollectionDetail({ id }: { id: string }) {
  const query = useQuery({
    queryKey: ["library", "collection", id],
    queryFn: () => getCollection(id),
  });
  return (
    <DetailPage query={query}>
      {(collection) => (
        <>
          <DetailHeader
            title={collection.title}
            badges={[collection.kind, collection.personal ? "Personal" : "Imported snapshot"]}
            record={collection}
          >
            {collection.snapshot && (
              <p className="text-xs text-muted-foreground">
                {recordedDate(collection.snapshot.captured)} · {collection.snapshot.completeness}{" "}
                snapshot · {collection.snapshot.entries?.length ?? 0} entries
              </p>
            )}
          </DetailHeader>
          {collection.personal ? (
            <CollectionEditor collection={collection} />
          ) : (
            <ImportedCollection collection={collection} />
          )}
          <SnapshotHistory id={id} />
        </>
      )}
    </DetailPage>
  );
}
