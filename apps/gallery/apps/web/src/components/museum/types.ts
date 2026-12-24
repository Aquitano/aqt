import type { RouterOutputs } from "@/utils/trpc";

export type LobbyExhibition = RouterOutputs["exhibitions"]["lobby"]["exhibitions"][number];

/** The renderer payload for one exhibition. `journal.collections.exhibit`
 * returns the same shape, so private collections reuse every view. */
export type ExhibitionPayload = NonNullable<RouterOutputs["exhibitions"]["bySlug"]>;

export type ExhibitionKind = ExhibitionPayload["kind"];
/** The kinds a curator picks from; `personal` is the journal's private
 * collection and never reaches the studio or the lobby. */
export type CuratedKind = Exclude<ExhibitionKind, "personal">;

export const KIND_LABEL = {
  exhibition: "Exhibition",
  artist_collection: "Artist collection",
  collection: "Collection",
  custom: "Custom",
} satisfies Record<CuratedKind, string>;

export function kindLabel(kind: ExhibitionKind) {
  return kind === "personal" ? "Private collection" : KIND_LABEL[kind];
}

export type GalleryTheme = ExhibitionPayload["theme"];
export type ArtworkData = ExhibitionPayload["rooms"][number]["artworks"][number];

/** The part of an exhibition the 3D renderer needs. */
export type GalleryContent = Pick<
  ExhibitionPayload,
  "id" | "name" | "tagline" | "description" | "theme" | "rooms"
>;
