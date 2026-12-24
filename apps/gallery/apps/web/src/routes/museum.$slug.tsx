import { env } from "@aqt/gallery-env/web";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useHydrated } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { useVisitAnalytics } from "@/components/museum/analytics";
import { MuseumNotice } from "@/components/museum/notice";
import { useTRPC } from "@/utils/trpc";

import "@/components/museum/museum.css";

const MuseumExperience = lazy(() => import("@/components/museum/museum-experience"));

type MuseumSearch = { artwork?: string };

export const Route = createFileRoute("/museum/$slug")({
  component: GalleryPage,
  validateSearch: (search: Record<string, unknown>): MuseumSearch => {
    const artwork = search.artwork;
    return typeof artwork === "string" && artwork.length > 0 ? { artwork } : {};
  },
  notFoundComponent: () => (
    <MuseumNotice title="No such hall" body="This exhibition doesn't exist." />
  ),
  // Fetch just the meta fields server-side so crawlers see a rich preview.
  // Resilient by design: a miss/error degrades to the generic title rather
  // than failing the route.
  loader: async ({ context, params }) => {
    try {
      const meta = await context.queryClient.ensureQueryData(
        context.trpc.exhibitions.shareMeta.queryOptions({ slug: params.slug }),
      );
      return { meta };
    } catch {
      return { meta: null };
    }
  },
  head: ({ params, loaderData }) => {
    const meta = loaderData?.meta;
    if (!meta) {
      return { meta: [{ title: "Exhibition — AQT Gallery" }] };
    }
    const ogImage = `${env.VITE_SERVER_URL}/og-image/${params.slug}`;
    const description =
      meta.tagline || meta.description || "Step inside and walk through this exhibition in 3D.";
    return {
      meta: [
        { title: `${meta.name} — AQT Gallery` },
        { name: "description", content: description },
        { property: "og:type", content: "website" },
        { property: "og:title", content: meta.name },
        { property: "og:description", content: description },
        { property: "og:image", content: ogImage },
        { name: "twitter:card", content: "summary_large_image" },
        { name: "twitter:title", content: meta.name },
        { name: "twitter:description", content: description },
        { name: "twitter:image", content: ogImage },
      ],
    };
  },
});

function LoadingScreen() {
  return (
    <div className="flex h-screen flex-col items-center justify-center bg-[#0b0a09]">
      <div className="h-10 w-10 animate-spin rounded-full border-2 border-white/15 border-t-[#cbb87f]" />
      <p className="mt-6 text-[11px] tracking-[0.3em] text-white/45 uppercase">
        Opening the exhibition…
      </p>
    </div>
  );
}

function GalleryPage() {
  const { slug } = Route.useParams();
  const { artwork: deepLinkArtworkId } = Route.useSearch();
  const trpc = useTRPC();

  // 3D canvas is client-only; render after mount to keep SSR happy.
  const hydrated = useHydrated();

  // A published exhibition's content is fixed for the length of a visit, and
  // the world layout is rebuilt whenever this query data changes identity — so
  // never treat it as stale. Owners arriving from the studio see edits via the
  // explicit invalidation the studio already fires on save.
  const query = useQuery({
    ...trpc.exhibitions.bySlug.queryOptions({ slug }),
    staleTime: Number.POSITIVE_INFINITY,
  });

  // Anonymous visit counters, only for genuine public views: published, and
  // not the owner previewing their own exhibition (which the payload flags).
  const exhibition = query.data;
  useVisitAnalytics(exhibition?.isPublished && !exhibition.isOwner ? exhibition.id : null);

  if (!hydrated || query.isPending) {
    return <LoadingScreen />;
  }

  if (query.isError) {
    return (
      <MuseumNotice
        title="The lights went out"
        body="We couldn't load this exhibition from the collection service. Check your connection and try again."
        onRetry={() => void query.refetch()}
      />
    );
  }

  if (!exhibition) {
    return (
      <MuseumNotice
        title="No such hall"
        body="This exhibition doesn't exist — or hasn't been published yet."
      />
    );
  }

  return (
    <Suspense fallback={<LoadingScreen />}>
      <Link
        to="/exhibit/$slug"
        params={{ slug }}
        className="fixed top-5 right-5 z-40 rounded-full border border-white/30 bg-black/50 px-4 py-2 text-xs tracking-[0.18em] text-white uppercase backdrop-blur transition-colors hover:bg-black/70"
      >
        View in 2D
      </Link>
      <MuseumExperience
        key={exhibition.id}
        content={exhibition}
        deepLinkArtworkId={deepLinkArtworkId}
      />
      {exhibition.isPublished ? null : (
        <div className="pointer-events-none fixed inset-x-0 top-0 z-50 flex justify-center pt-4">
          <span className="rounded-full border border-[#cbb87f]/40 bg-black/60 px-5 py-2 text-[11px] tracking-[0.24em] text-[#e9dcb4] uppercase backdrop-blur">
            Draft preview — only you can see this exhibition
          </span>
        </div>
      )}
    </Suspense>
  );
}
