import { Button } from "@aqt/ui/components/button";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { CheckSquare, Plus } from "lucide-react";
import { useState } from "react";

import { ArchiveControls, type ArchiveFilters } from "@/components/gallery/archive-controls";
import { ArtworkTile } from "@/components/gallery/artwork-tile";
import { BulkActionBar } from "@/components/gallery/bulk-action-bar";
import { CosmosShell } from "@/components/gallery/cosmos-shell";
import { ExhibitionEditorDialog } from "@/components/gallery/exhibition-editor-dialog";
import { ExploreSwitch } from "@/components/gallery/explore-switch";
import { useImportController } from "@/components/gallery/import-provider";
import { MasonryWall, WallEmptyState } from "@/components/gallery/masonry-wall";
import { SpaceTile, type SpaceTileData } from "@/components/gallery/space-tile";
import { type ExploreView, isExploreView } from "@/components/gallery/types";
import { type CuratedExhibition, isCurated } from "@/components/gallery/use-exhibition-curation";
import { requireUser } from "@/functions/require-user";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useTRPC } from "@/utils/trpc";

type ExploreSearch = { view?: ExploreView };

export const Route = createFileRoute("/explore")({
  component: RouteComponent,
  validateSearch: (search: Record<string, unknown>): ExploreSearch =>
    isExploreView(search.view) && search.view !== "artworks" ? { view: search.view } : {},
  beforeLoad: requireUser,
});

const PAGE_SIZE = 60;

const SEARCH_HINT: Record<ExploreView, string> = {
  artworks: "Try 'Botticelli' or 'still life'",
  spaces: "Search galleries and museums",
};

function RouteComponent() {
  const view = Route.useSearch().view ?? "artworks";
  const [search, setSearch] = useState("");

  return (
    <CosmosShell
      active="explore"
      search={search}
      onSearch={setSearch}
      searchPlaceholder={SEARCH_HINT[view]}
    >
      {view === "artworks" ? <ArtworksWall search={search} /> : <SpacesWall search={search} />}
    </CosmosShell>
  );
}

function ArtworksWall({ search }: { search: string }) {
  const trpc = useTRPC();
  const { openImport } = useImportController();
  // Debounce the value that feeds the query key so typing doesn't fire a
  // request per keystroke; keepPreviousData avoids a loading flash between them.
  const debouncedSearch = useDebouncedValue(search);
  const [filters, setFilters] = useState<ArchiveFilters>({ scope: "all", sort: "newest" });
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // Paged, since "everyone" grows with every published work; a page's row
  // offset is the cursor, and a short page means the set is exhausted.
  const artworks = useInfiniteQuery({
    ...trpc.artworks.list.infiniteQueryOptions(
      {
        ...filters,
        query: debouncedSearch,
        limit: PAGE_SIZE,
      },
      {
        initialCursor: 0,
        getNextPageParam: (lastPage, pages) =>
          lastPage.length < PAGE_SIZE ? undefined : pages.length * PAGE_SIZE,
      },
    ),
    placeholderData: keepPreviousData,
  });
  const cards = artworks.data?.pages.flat() ?? [];

  const toggleSelect = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const toggleSelectMode = () => {
    setSelectMode(!selectMode);
    setSelected(new Set());
  };

  // Only act on selections still present in the current (filtered) view.
  const selectedInView = cards.filter((card) => selected.has(card.id));

  return (
    <>
      <ArchiveControls
        lead={<ExploreSwitch active="artworks" />}
        filters={filters}
        onFilters={setFilters}
        count={artworks.hasNextPage ? undefined : cards.length}
        action={
          <Button variant={selectMode ? "secondary" : "ghost"} size="sm" onClick={toggleSelectMode}>
            <CheckSquare data-icon="inline-start" />
            {selectMode ? "Done" : "Select"}
          </Button>
        }
      />
      {artworks.isSuccess && cards.length === 0 ? (
        <WallEmptyState title={search ? "Nothing matches." : "Your archive is waiting."}>
          <p>
            {search
              ? "Try another title, artist or tag."
              : "Import images to start the wall, then shape each work into a journal entry."}
          </p>
          {search ? null : (
            <Button className="mt-5" onClick={openImport}>
              <Plus data-icon="inline-start" />
              Import artworks
            </Button>
          )}
        </WallEmptyState>
      ) : (
        <>
          <MasonryWall>
            {cards.map((artwork, index) => (
              <ArtworkTile
                key={artwork.id}
                artwork={artwork}
                index={index}
                selectable={selectMode}
                selected={selected.has(artwork.id)}
                onToggleSelect={toggleSelect}
              />
            ))}
          </MasonryWall>
          {artworks.hasNextPage ? (
            <div className="flex justify-center py-6">
              <Button
                variant="outline"
                disabled={artworks.isFetchingNextPage}
                onClick={() => void artworks.fetchNextPage()}
              >
                {artworks.isFetchingNextPage ? "Loading…" : "Show more"}
              </Button>
            </div>
          ) : null}
        </>
      )}
      {selectMode && selectedInView.length > 0 ? (
        <BulkActionBar selected={selectedInView} onClear={() => setSelected(new Set())} />
      ) : null}
    </>
  );
}

function toSpace(e: CuratedExhibition): SpaceTileData {
  return {
    id: e.id,
    slug: e.slug,
    name: e.name,
    tagline: e.tagline,
    coverImageUrl: e.coverImageUrl,
    isPublished: e.isPublished,
    roomCount: e.rooms.length,
    artworkCount: e.rooms.reduce((total, room) => total + room.placements.length, 0),
  };
}

/** Your own galleries and museums (drafts included) first, then everything
 * other curators have published. */
function SpacesWall({ search }: { search: string }) {
  const trpc = useTRPC();
  const mine = useQuery(trpc.exhibitions.mine.queryOptions());
  const lobby = useQuery(trpc.exhibitions.lobby.queryOptions());
  const [editorOpen, setEditorOpen] = useState(false);
  const needle = search.trim().toLowerCase();
  const own = (mine.data ?? []).filter(isCurated).map(toSpace);
  const ownIds = new Set(own.map((e) => e.id));
  const published = (lobby.data?.exhibitions ?? [])
    .filter((e) => !ownIds.has(e.id))
    .map((e) => ({ ...e, isPublished: true }));
  const spaces = [...own, ...published].filter(
    (e) => !needle || e.name.toLowerCase().includes(needle),
  );
  const loaded = mine.isSuccess && lobby.isSuccess;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 py-4">
        <ExploreSwitch active="spaces" />
        <div className="ml-auto flex items-center gap-3">
          <span className="text-xs text-muted-foreground tabular-nums">
            {spaces.length} {spaces.length === 1 ? "space" : "spaces"}
          </span>
          <Button size="sm" onClick={() => setEditorOpen(true)}>
            <Plus data-icon="inline-start" />
            New gallery
          </Button>
        </div>
      </div>
      {loaded && spaces.length === 0 ? (
        <WallEmptyState title={needle ? "Nothing matches." : "No spaces yet."}>
          <p>
            {needle
              ? "Try another gallery or museum name."
              : "A gallery is one room of works from your archive. Add more rooms in the studio and it becomes a museum."}
          </p>
          {needle ? null : (
            <Button className="mt-5" onClick={() => setEditorOpen(true)}>
              <Plus data-icon="inline-start" />
              New gallery
            </Button>
          )}
        </WallEmptyState>
      ) : (
        <MasonryWall>
          {spaces.map((exhibition, index) => (
            <SpaceTile key={exhibition.id} exhibition={exhibition} index={index} />
          ))}
        </MasonryWall>
      )}
      <ExhibitionEditorDialog open={editorOpen} onOpenChange={setEditorOpen} />
    </>
  );
}
