import { Badge } from "@aqt/ui/components/badge";
import { Button } from "@aqt/ui/components/button";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useHydrated } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { CosmosShell } from "@/components/gallery/cosmos-shell";
import {
  CollectionExhibition2D,
  type ExhibitionLayout,
} from "@/components/journal/collection-exhibition-2d";
import { requireUser } from "@/functions/require-user";
import { useTRPC } from "@/utils/trpc";

import "@/components/museum/museum.css";

const MuseumExperience = lazy(() => import("@/components/museum/museum-experience"));
type CollectionSearch = {
  view?: "2d" | "3d";
  layout?: ExhibitionLayout;
  artwork?: string;
};

export const Route = createFileRoute("/collection/$collectionId")({
  component: CollectionExhibitionPage,
  beforeLoad: requireUser,
  validateSearch: (search: Record<string, unknown>): CollectionSearch => ({
    view: search.view === "3d" ? "3d" : "2d",
    layout: search.layout === "list" ? "list" : "masonry",
    artwork:
      typeof search.artwork === "string" && search.artwork.length > 0 ? search.artwork : undefined,
  }),
});

function CollectionMessage({ title, body }: { title: string; body: string }) {
  return (
    <CosmosShell active="journal">
      <div className="mx-auto grid min-h-[70dvh] max-w-xl place-items-center text-center">
        <div>
          <h1 className="text-3xl font-semibold tracking-[-0.03em]">{title}</h1>
          <p className="mt-3 text-sm leading-6 text-muted-foreground">{body}</p>
          <Button
            className="mt-6"
            variant="outline"
            nativeButton={false}
            render={<Link to="/journal" />}
          >
            Back to journal
          </Button>
        </div>
      </div>
    </CosmosShell>
  );
}

const opening = (
  <CollectionMessage title="Opening collection" body="Preparing your private exhibition." />
);

function CollectionExhibitionPage() {
  const { collectionId } = Route.useParams();
  const { view, layout = "masonry", artwork } = Route.useSearch();
  const navigate = Route.useNavigate();
  const trpc = useTRPC();
  const { data: collection, isPending } = useQuery(
    trpc.journal.collections.exhibit.queryOptions({ collectionId }),
  );
  // The 3D canvas is client-only.
  const hydrated = useHydrated();

  if (isPending || (view === "3d" && !hydrated)) return opening;
  if (!collection) {
    return (
      <CollectionMessage
        title="Collection unavailable"
        body="This private collection could not be opened."
      />
    );
  }
  if (view === "3d") {
    return (
      <Suspense fallback={opening}>
        <Button
          className="fixed top-5 right-5 z-40 backdrop-blur"
          variant="secondary"
          size="sm"
          nativeButton={false}
          render={
            <Link
              to="/collection/$collectionId"
              params={{ collectionId }}
              search={{ view: "2d", layout }}
            />
          }
        >
          View in 2D
        </Button>
        <div className="pointer-events-none fixed inset-x-0 top-0 z-50 flex justify-center pt-4">
          <Badge variant="secondary" className="h-auto px-4 py-1.5 backdrop-blur">
            Private collection
          </Badge>
        </div>
        <MuseumExperience key={collection.id} content={collection} />
      </Suspense>
    );
  }
  return (
    <CollectionExhibition2D
      collection={collection}
      layout={layout}
      selectedArtworkId={artwork}
      onSelect={(artworkId) =>
        void navigate({ search: { view: "2d", layout, artwork: artworkId }, replace: true })
      }
    />
  );
}
