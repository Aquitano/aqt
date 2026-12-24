import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";

import { ArchiveControls, type ArchiveFilters } from "@/components/gallery/archive-controls";
import { CosmosShell } from "@/components/gallery/cosmos-shell";
import { WallEmptyState } from "@/components/gallery/masonry-wall";
import { SectionLabel } from "@/components/gallery/section-label";
import { requireUser } from "@/functions/require-user";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/reviews")({
  component: RouteComponent,
  beforeLoad: requireUser,
});

function RouteComponent() {
  const trpc = useTRPC();
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebouncedValue(search);
  const [filters, setFilters] = useState<ArchiveFilters>({ sort: "rating" });
  const artworks = useQuery({
    ...trpc.artworks.list.queryOptions({ ...filters, query: debouncedSearch, ratingMin: 1 }),
    placeholderData: keepPreviousData,
  });
  const reviewed = artworks.data ?? [];

  return (
    <CosmosShell active="reviews" search={search} onSearch={setSearch}>
      <div className="mx-auto w-full max-w-[1120px] pt-6">
        <div className="mb-6">
          <SectionLabel>Seen and scored</SectionLabel>
          <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em]">Reviews</h1>
        </div>
        <ArchiveControls filters={filters} onFilters={setFilters} count={reviewed.length} />
        {reviewed.length === 0 ? (
          <WallEmptyState title="No reviews yet.">
            <p>Open an artwork and add a rating or review to build this page.</p>
          </WallEmptyState>
        ) : (
          <div className="-mx-3 flex flex-col">
            {reviewed.map((artwork) => (
              <Link
                key={artwork.id}
                to="/artworks/$artworkId"
                params={{ artworkId: artwork.id }}
                className="grid grid-cols-[1fr_auto_auto] items-center gap-4 rounded-xl px-3 py-2.5 text-sm transition-colors hover:bg-secondary/60"
              >
                <span className="truncate">{artwork.title}</span>
                <strong className="tabular-nums">{artwork.rating}/5</strong>
                <small className="text-muted-foreground">
                  {artwork.artist || artwork.artworkType}
                </small>
              </Link>
            ))}
          </div>
        )}
      </div>
    </CosmosShell>
  );
}
