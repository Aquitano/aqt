import { buildWorldLayout, type WorldLayout } from "@aqt/gallery-layout";

import type { ArtworkData, GalleryContent } from "../types";

/** Everything the renderer derives once per gallery payload. */
export type MuseumWorld = {
  world: WorldLayout;
  artworkById: Map<string, ArtworkData>;
};

export function buildMuseumWorld(content: GalleryContent): MuseumWorld {
  const rooms = content.rooms.map((room) => ({
    ...room,
    artworks: room.artworks.map((artwork) => ({ ...artwork, ...artwork.placement })),
  }));
  const artworks = content.rooms.flatMap((room) => room.artworks);
  return {
    world: buildWorldLayout({ rooms }),
    artworkById: new Map(artworks.map((artwork) => [artwork.id, artwork])),
  };
}
