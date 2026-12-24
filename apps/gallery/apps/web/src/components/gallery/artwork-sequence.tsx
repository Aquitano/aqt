import { Button } from "@aqt/ui/components/button";
import { cn } from "@aqt/ui/lib/utils";
import { ChevronDown, ChevronUp, GripVertical, Star, X } from "lucide-react";
import { type ReactNode, useState } from "react";

import { ArtworkThumb } from "./artwork-thumb";
import { lintArtworkAnchor } from "./lint-panel";

type SequenceArtwork = {
  id: string;
  title: string;
  artist: string | null;
  thumbnailUrl: string | null;
};

/** An ordered hang: drag or step works into place, choose the cover, take works
 * out. Dropping or stepping calls `onMove` with the work whose slot to take. */
export function ArtworkSequence({
  artworks,
  coverArtworkId,
  implicitCoverId,
  disabled = false,
  onMove,
  onCover,
  onRemove,
  renderDetails,
}: {
  artworks: SequenceArtwork[];
  coverArtworkId: string | null;
  /** The work shown as cover while none is chosen. */
  implicitCoverId: string | undefined;
  disabled?: boolean;
  onMove: (artworkId: string, targetId: string) => void;
  onCover: (artworkId: string | null) => void;
  onRemove: (artworkId: string) => void;
  renderDetails?: (artwork: SequenceArtwork) => ReactNode;
}) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const endDrag = () => {
    setDragId(null);
    setOverId(null);
  };

  return (
    <ul className="flex flex-col gap-1">
      {artworks.map((artwork, index) => {
        const { id, title } = artwork;
        const chosenCover = coverArtworkId === id;
        const isCover = chosenCover || (!coverArtworkId && implicitCoverId === id);
        const previous = artworks[index - 1];
        const next = artworks[index + 1];
        const coverLabel = chosenCover
          ? `${title} is the cover, click to reset`
          : `Use ${title} as cover`;
        return (
          <li
            key={id}
            id={lintArtworkAnchor(id)}
            className={cn(
              "flex items-center gap-3 rounded-xl px-3 py-2 transition-colors hover:bg-secondary/60",
              dragId === id && "opacity-50",
              overId === id && dragId && dragId !== id && "bg-secondary",
            )}
            onDragOver={(event) => {
              event.preventDefault();
              if (dragId && overId !== id) setOverId(id);
            }}
            onDrop={(event) => {
              event.preventDefault();
              if (dragId && dragId !== id) onMove(dragId, id);
              endDrag();
            }}
          >
            {/* Everything but the note field is a handle, so its text stays selectable. */}
            <div
              className={cn("flex items-center gap-3 self-start", !disabled && "cursor-grab")}
              draggable={!disabled}
              onDragStart={(event) => {
                setDragId(id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", id);
              }}
              onDragEnd={endDrag}
            >
              <GripVertical aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <span className="w-5 text-center text-xs text-muted-foreground tabular-nums">
                {index + 1}
              </span>
              <ArtworkThumb artwork={artwork} className="size-12" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm">{title}</p>
              <p className="truncate text-xs text-muted-foreground">
                {artwork.artist ?? "Unknown artist"}
              </p>
              {renderDetails?.(artwork)}
            </div>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Move ${title} up`}
                disabled={disabled || !previous}
                onClick={() => previous && onMove(id, previous.id)}
              >
                <ChevronUp />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Move ${title} down`}
                disabled={disabled || !next}
                onClick={() => next && onMove(id, next.id)}
              >
                <ChevronDown />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-pressed={chosenCover}
                aria-label={coverLabel}
                title={coverLabel}
                className={cn(isCover && "text-amber-400")}
                disabled={disabled}
                onClick={() => onCover(chosenCover ? null : id)}
              >
                <Star fill={isCover ? "currentColor" : "none"} />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${title}`}
                className="hover:text-destructive"
                disabled={disabled}
                onClick={() => onRemove(id)}
              >
                <X />
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
