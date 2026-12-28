import type { RouterOutputs } from "@/utils/trpc";

export type ArtworkCard = RouterOutputs["artworks"]["list"][number];
export type ArtworkType = ArtworkCard["artworkType"];

export const ARTWORK_TYPES: { value: ArtworkType; label: string }[] = [
  { value: "painting", label: "Painting" },
  { value: "photo", label: "Photo" },
  { value: "sculpture", label: "Sculpture" },
  { value: "print", label: "Print" },
  { value: "object", label: "Object" },
  { value: "other", label: "Other" },
];

export type ActiveGalleryTab = "explore" | "journal" | "reviews" | "connect";

/** What the explore wall shows: single works, or spaces (one-room galleries
 * and multi-room museums together). */
export type ExploreView = "artworks" | "spaces";

export const EXPLORE_VIEWS = ["artworks", "spaces"] as const;

export function isExploreView(value: unknown): value is ExploreView {
  return EXPLORE_VIEWS.includes(value as ExploreView);
}
