import { Badge } from "@aqt/ui/components/badge";
import { Button } from "@aqt/ui/components/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@aqt/ui/components/empty";
import { Input } from "@aqt/ui/components/input";
import { Skeleton } from "@aqt/ui/components/skeleton";
import { cn } from "@aqt/ui/lib/utils";
import {
  useInfiniteQuery,
  type InfiniteData,
  type UseInfiniteQueryResult,
} from "@tanstack/react-query";
import { Plus, Search, type LucideIcon } from "lucide-react";
import { useRef, useState, type ComponentProps, type ReactNode } from "react";

import { Choice, formValues, plainOptions } from "@/components/form";
import { ErrorNotice, SourceLabel } from "@/components/library-common";
import { PAGE_SIZE } from "@/lib/api";
import type { LibraryFilters } from "@/lib/library-api";
import {
  isSelected,
  navigate,
  readLibraryFilters,
  readSelection,
  select,
  useURLParams,
  writeLibraryFilters,
  type LibraryViewName,
  type Selection,
} from "@/lib/navigation";

/** Pages a list the server slices by offset, as one flat list. */
export function useOffsetPages<T>(
  queryKey: readonly unknown[],
  fetchPage: (offset: number) => Promise<T[]>,
  enabled = true,
) {
  return useInfiniteQuery({
    queryKey,
    enabled,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    getNextPageParam: (last, pages) =>
      last.length === PAGE_SIZE ? pages.length * PAGE_SIZE : undefined,
    select: flatten<T>,
  });
}

export function flatten<T>(data: InfiniteData<T[]>) {
  return data.pages.flat();
}

/** A paged query's rows with its loading, empty, error and load-more states. */
export function PagedList<T>({
  query,
  rows,
  loading,
  empty,
  more = "Load more",
  children,
}: {
  query: UseInfiniteQueryResult;
  rows: T[] | undefined;
  loading?: ReactNode;
  empty?: ReactNode;
  more?: string;
  children: (row: T, index: number) => ReactNode;
}) {
  return (
    <>
      {query.isLoading && (loading ?? <ListSkeleton />)}
      {rows?.length === 0 && empty}
      {rows?.map(children)}
      {query.isError && <ErrorNotice error={query.error} />}
      {query.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mx-1.5 my-2"
          disabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? "Loading…" : more}
        </Button>
      )}
    </>
  );
}

export function ListSkeleton() {
  return (
    <div className="space-y-2 px-2.5 py-2">
      {["one", "two", "three", "four", "five", "six", "seven", "eight"].map((key) => (
        <div key={key} className="space-y-1.5 py-1">
          <Skeleton className="h-3.5 w-1/2" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-3/4" />
        </div>
      ))}
    </div>
  );
}

export function ListEmpty({ title, description }: { title: string; description?: string }) {
  return (
    <Empty className="py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Search />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

/** A list row that opens target and is highlighted while target is open. */
export function Row({
  target,
  className,
  ...props
}: ComponentProps<"button"> & { target: Selection }) {
  const selected = isSelected(readSelection(useURLParams()), target);
  return (
    <button
      type="button"
      data-row
      data-selected={selected || undefined}
      disabled={!target && !props.onClick}
      onClick={() => select(target)}
      className={cn(
        "block w-full rounded-lg border border-transparent px-2.5 py-2 text-left enabled:hover:bg-accent/50",
        selected && "border-border bg-accent",
        className,
      )}
      {...props}
    />
  );
}

export function RecordRow({
  target,
  icon: Icon,
  title,
  record,
  kind,
  children,
}: {
  target: Selection;
  icon: LucideIcon;
  title: ReactNode;
  record: { source: string; account: string };
  kind: string;
  children?: ReactNode;
}) {
  return (
    <Row target={target} className="flex items-start gap-3 p-3">
      <div className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Icon className="size-5" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <span className="line-clamp-2 text-sm font-medium break-words">{title}</span>
        <SourceLabel {...record} />
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <Badge variant="outline">{kind}</Badge>
          {children}
        </div>
      </div>
    </Row>
  );
}

/** A library list: heading, filter row and paged records under one URL filter set. */
export function LibraryPage<T>({
  view,
  records,
  fetchPage,
  title,
  description,
  noun,
  kinds,
  empty,
  emptyHint,
  renderCreate,
  above,
  children,
}: {
  view: LibraryViewName;
  records: string;
  fetchPage: (filters: LibraryFilters, offset: number) => Promise<T[]>;
  title: string;
  description: string;
  noun: string;
  kinds: string[];
  empty: string;
  emptyHint: string;
  renderCreate?: (onClose: () => void) => ReactNode;
  above?: ReactNode;
  children: (row: T) => ReactNode;
}) {
  const filters = readLibraryFilters(useURLParams(), view);
  const form = useRef<HTMLFormElement>(null);
  const [adding, setAdding] = useState(false);
  const query = useOffsetPages(["library", records, filters], (offset) =>
    fetchPage(filters, offset),
  );
  function submit(kind?: string) {
    if (!form.current) return;
    const value = formValues(form.current);
    const chosen = kind ?? value("kind");
    navigate((params) =>
      writeLibraryFilters(params, view, {
        q: value("q"),
        source: value("source"),
        kind: chosen === "all" ? "" : chosen,
      }),
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-start justify-between gap-3 p-4">
        <div>
          <h2 className="text-lg font-semibold">{title}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        </div>
        {renderCreate && (
          <Button variant="outline" size="sm" onClick={() => setAdding(!adding)}>
            <Plus data-icon="inline-start" />
            New
          </Button>
        )}
      </div>
      <form
        key={JSON.stringify(filters)}
        ref={form}
        className="flex flex-wrap gap-2 px-4 pb-4"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Input
          name="q"
          aria-label={`Search ${noun}`}
          className="basis-full"
          defaultValue={filters.q}
          placeholder={`Search ${noun}…`}
        />
        <Choice
          name="kind"
          label={`${noun} kind`}
          className="min-w-28 flex-1"
          defaultValue={filters.kind ?? "all"}
          options={[{ value: "all", label: "All kinds" }, ...plainOptions(kinds)]}
          onChange={submit}
        />
        <Input
          name="source"
          aria-label="Filter source"
          className="min-w-28 flex-1"
          defaultValue={filters.source}
          placeholder="Source"
        />
        <Button type="submit" variant="outline">
          <Search data-icon="inline-start" />
          Filter
        </Button>
      </form>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
        {adding && renderCreate?.(() => setAdding(false))}
        {above}
        <PagedList
          query={query}
          rows={query.data}
          empty={<ListEmpty title={empty} description={emptyHint} />}
          more={`Load more ${noun}`}
        >
          {children}
        </PagedList>
      </div>
    </div>
  );
}
