import type { RoomAnalysis } from "@aqt/gallery-layout";
import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { cn } from "@aqt/ui/lib/utils";
import { ChevronDown, ChevronUp, Plus, Trash2, TriangleAlert } from "lucide-react";
import { useState } from "react";

import { ArtworkSequence } from "./artwork-sequence";
import { ConfirmDialog } from "./confirm-dialog";
import { EmptyNote } from "./empty-note";
import { FormField } from "./form-field";
import { lintRoomAnchor } from "./lint-panel";
import type { ExhibitionCuration, HungArtwork, RoomView } from "./use-exhibition-curation";
import { WallPlacementEditor } from "./wall-placement-editor";

/** One room in the studio: its name and description, and its hang as an ordered
 * list or as a plan of the walls. */
export function RoomCard({
  room,
  curation,
  analyze,
  isActiveTarget,
  onAdd,
}: {
  room: RoomView;
  curation: ExhibitionCuration;
  /** The room's wall loads for a candidate hang. */
  analyze: (artworks: HungArtwork[]) => RoomAnalysis | null;
  isActiveTarget: boolean;
  onAdd: () => void;
}) {
  const { busy, exhibition, rooms } = curation;
  const [draft, setDraft] = useState({
    name: room.name,
    description: room.description ?? "",
  });
  const [view, setView] = useState<"order" | "walls">("order");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const index = rooms.findIndex((r) => r.id === room.id);
  const above = rooms[index - 1];
  const below = rooms[index + 1];
  const singleRoom = rooms.length === 1;
  const name = draft.name.trim();
  const description = draft.description.trim();
  const dirty = name !== room.name || description !== (room.description ?? "");

  return (
    <div
      id={lintRoomAnchor(room.id)}
      className={cn(
        "flex flex-col gap-4 rounded-2xl bg-card p-5 transition-colors",
        isActiveTarget && !singleRoom && "bg-secondary",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {singleRoom ? null : (
          <span className="grid size-6 shrink-0 place-items-center rounded-full bg-background text-xs text-muted-foreground">
            {index + 1}
          </span>
        )}
        <Input
          value={draft.name}
          aria-label="Room name"
          className="min-w-0 flex-1"
          disabled={busy}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
        <div className="flex items-center gap-1">
          {singleRoom ? null : (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Move room up"
                title="Move room up"
                disabled={busy || !above}
                onClick={() => above && void curation.moveRoom(room.id, above.id)}
              >
                <ChevronUp />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Move room down"
                title="Move room down"
                disabled={busy || !below}
                onClick={() => below && void curation.moveRoom(room.id, below.id)}
              >
                <ChevronDown />
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Delete room"
            title="Delete room"
            className="hover:text-destructive"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 />
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <FormField id={`room-desc-${room.id}`} label="Room description" className="flex-1">
          <Input
            id={`room-desc-${room.id}`}
            value={draft.description}
            placeholder="Shown on the wall as visitors enter"
            disabled={busy}
            onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          />
        </FormField>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !dirty || !name}
          onClick={() =>
            void curation.updateRoom(room.id, { name, description: description || null })
          }
        >
          Save room
        </Button>
      </div>

      {room.artworks.length === 0 ? (
        <EmptyNote>Empty room. Add artworks from your archive below.</EmptyNote>
      ) : (
        <>
          <div className="inline-flex items-center gap-0.5 self-start rounded-full bg-background p-1">
            {(["order", "walls"] as const).map((option) => (
              <Button
                key={option}
                size="xs"
                variant={view === option ? "secondary" : "ghost"}
                className="capitalize"
                onClick={() => setView(option)}
              >
                {option}
              </Button>
            ))}
          </div>
          {view === "walls" ? (
            <WallPlacementEditor
              artworks={room.artworks}
              analyze={analyze}
              disabled={busy}
              onChange={(artworkId, patch) => curation.setPlacement(room.id, artworkId, patch)}
            />
          ) : (
            <ArtworkSequence
              artworks={room.artworks}
              coverArtworkId={exhibition?.coverArtworkId ?? null}
              implicitCoverId={rooms.find((r) => r.artworks.length > 0)?.artworks[0]?.id}
              disabled={busy}
              onMove={(id, targetId) => curation.moveInRoom(room.id, id, targetId)}
              onCover={(coverArtworkId) =>
                void curation.update(
                  { coverArtworkId },
                  coverArtworkId ? "Cover updated" : "Cover reset",
                )
              }
              onRemove={(id) => curation.removeFromRoom(room.id, id)}
            />
          )}
        </>
      )}

      {room.warnings.map((warning) => (
        <p
          key={`${warning.code}-${warning.artworkId ?? warning.wall ?? ""}`}
          className={cn(
            "flex items-start gap-2 text-sm",
            warning.level === "error" ? "text-destructive" : "text-warning",
          )}
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          {warning.message}
        </p>
      ))}

      <Button variant="outline" size="sm" className="self-start" disabled={busy} onClick={onAdd}>
        <Plus data-icon="inline-start" />
        {singleRoom ? "Add artworks" : "Add artworks to this room"}
      </Button>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete the room "${room.name}"?`}
        description="The artworks themselves are kept."
        confirmLabel="Delete room"
        pending={busy}
        onConfirm={() => void curation.deleteRoom(room.id)}
      />
    </div>
  );
}
