import { cn } from "@aqt/ui/lib/utils";
import { Check, Plus } from "lucide-react";

import { ArtworkThumb } from "./artwork-thumb";

type PickableArtwork = {
  id: string;
  title: string;
  artist: string | null;
  thumbnailUrl: string | null;
};

/** Image, title and artist, stacked. */
export function ArtworkFigure({ artwork }: { artwork: PickableArtwork }) {
  return (
    <>
      <div className="overflow-hidden rounded-lg">
        <ArtworkThumb
          artwork={artwork}
          className="aspect-[4/3] w-full transition-transform duration-200 group-hover:scale-[1.02] motion-reduce:transition-none"
        />
      </div>
      <p className="truncate pt-2 text-sm font-medium">{artwork.title}</p>
      <p className="truncate text-xs text-muted-foreground">{artwork.artist || "Unknown artist"}</p>
    </>
  );
}

/** Grid of toggle tiles. `selectedIds` is in picking order, which `numbered`
 * shows on the tiles. */
export function ArtworkPicker({
  artworks,
  selectedIds,
  onToggle,
  numbered = false,
  disabled = false,
  className,
}: {
  artworks: PickableArtwork[];
  selectedIds: string[];
  onToggle: (artworkId: string) => void;
  numbered?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const orderById = new Map(selectedIds.map((id, index) => [id, index + 1]));
  return (
    <div className={cn("grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-3", className)}>
      {artworks.map((artwork) => {
        const order = orderById.get(artwork.id);
        return (
          <button
            key={artwork.id}
            type="button"
            aria-pressed={order !== undefined}
            disabled={disabled}
            onClick={() => onToggle(artwork.id)}
            className={cn(
              "group relative rounded-xl p-2 text-left transition-colors outline-none [contain-intrinsic-size:auto_11rem] [content-visibility:auto] focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50",
              order === undefined ? "hover:bg-secondary/60" : "bg-secondary",
            )}
          >
            <ArtworkFigure artwork={artwork} />
            <span
              aria-hidden="true"
              className={cn(
                "absolute top-4 right-4 grid size-6 place-items-center rounded-full text-xs tabular-nums [&_svg]:size-3.5",
                order === undefined
                  ? "bg-background/85 text-muted-foreground"
                  : "bg-foreground text-background",
              )}
            >
              {order === undefined ? <Plus /> : numbered ? order : <Check />}
            </span>
          </button>
        );
      })}
    </div>
  );
}
