import { createFileRoute } from "@tanstack/react-router";

import { ArtworkDetailEditor } from "@/components/gallery/artwork-detail-editor";
import { CosmosShell } from "@/components/gallery/cosmos-shell";
import { requireUser } from "@/functions/require-user";

export const Route = createFileRoute("/artworks/$artworkId")({
  component: RouteComponent,
  beforeLoad: requireUser,
});

function RouteComponent() {
  const { artworkId } = Route.useParams();

  return (
    <CosmosShell active="explore">
      <ArtworkDetailEditor artworkId={artworkId} />
    </CosmosShell>
  );
}
