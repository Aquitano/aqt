import type { RoomAnalysis, WallId } from "@aqt/gallery-layout";
import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { cn } from "@aqt/ui/lib/utils";
import { AlertTriangle, ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { ArtworkThumb } from "./artwork-thumb";
import { FormField } from "./form-field";
import type { HungArtwork, PlacementPatch } from "./use-exhibition-curation";

const WALLS: WallId[] = ["north", "south", "east", "west"];
const WALL_LABEL: Record<WallId, string> = {
  north: "North",
  south: "South",
  east: "East",
  west: "West",
};
const OFFSET_STEP = 0.02;
/** Corner padding (percent of the board) so chips on adjacent walls never stack
 * in the same corner. */
const CORNER_PAD = 9;

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

/** The renderer parameterizes east/west walls south→north, but this board has
 * north at the top. Everything here works in board offsets, so side walls flip
 * when a placement is read and when it is saved. */
function flipSideWall<T extends PlacementPatch>(placement: T): T {
  const { wall, wallOffset } = placement;
  return (wall === "east" || wall === "west") && wallOffset != null
    ? { ...placement, wallOffset: 1 - wallOffset }
    : placement;
}

/** The wall closest to a point in the board's 0..1 space, and the normalized
 * offset along that wall. Routing the whole board to its nearest edge makes a
 * chip easy to drop without hitting a thin strip exactly. */
function nearestWall(rx: number, ry: number): { wall: WallId; wallOffset: number } {
  const dist: Record<WallId, number> = {
    north: ry,
    south: 1 - ry,
    west: rx,
    east: 1 - rx,
  };
  let wall: WallId = "north";
  for (const w of WALLS) {
    if (dist[w] < dist[wall]) wall = w;
  }
  return { wall, wallOffset: wall === "north" || wall === "south" ? rx : ry };
}

/** Absolute position of a chip on the board for a given wall + offset. Along-wall
 * offset maps to a percentage inset from the corners; the cross-wall axis is a
 * fixed distance from the edge. */
function chipStyle(wall: WallId, offset: number): React.CSSProperties {
  const transform = "translate(-50%, -50%)";
  const along = `${CORNER_PAD + clamp01(offset) * (100 - 2 * CORNER_PAD)}%`;
  const edge = "22px";
  switch (wall) {
    case "north":
      return { left: along, top: edge, transform };
    case "south":
      return { left: along, bottom: edge, transform };
    case "west":
      return { top: along, left: edge, transform };
    case "east":
      return { top: along, right: edge, transform };
  }
}

/** `moved` turns true once the pointer moves, so a plain click only selects and
 * doesn't hang an auto-placed work. */
type Drag = { id: string; wall: WallId; wallOffset: number; moved: boolean };

export function WallPlacementEditor({
  artworks,
  analyze,
  disabled,
  onChange,
}: {
  artworks: HungArtwork[];
  /** The room's wall loads for a candidate hang, so the overflow warning tracks
   * the pointer. */
  analyze: (artworks: HungArtwork[]) => RoomAnalysis | null;
  disabled: boolean;
  onChange: (artworkId: string, patch: PlacementPatch) => void;
}) {
  const boardRef = useRef<HTMLDivElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);

  const onBoard = artworks
    .map(flipSideWall)
    .map((a) =>
      drag?.moved && drag.id === a.id ? { ...a, wall: drag.wall, wallOffset: drag.wallOffset } : a,
    );
  const analysis = analyze(onBoard.map(flipSideWall));
  // An auto-placed room splits into wings before it overflows, so only a
  // curated one can be over capacity. The linter follows the same rule.
  const overflowing = analysis?.curated ? analysis.walls.filter((w) => w.overflow) : [];
  const unplaced = onBoard.filter((a) => a.wall == null);
  const selected = onBoard.find((a) => a.id === selectedId);

  const place = (a: HungArtwork, patch: PlacementPatch) =>
    onChange(a.id, flipSideWall({ wall: a.wall, ...patch }));
  const nudge = (a: HungArtwork, delta: number) => {
    if (a.wall) place(a, { wallOffset: clamp01((a.wallOffset ?? 0.5) + delta) });
  };

  const onPointerMove = useEffectEvent((event: PointerEvent) => {
    const rect = boardRef.current?.getBoundingClientRect();
    if (!rect || !drag) return;
    const spot = nearestWall(
      clamp01((event.clientX - rect.left) / rect.width),
      clamp01((event.clientY - rect.top) / rect.height),
    );
    setDrag({ ...drag, ...spot, moved: true });
  });
  const onPointerUp = useEffectEvent(() => {
    const dragged = artworks.find((a) => a.id === drag?.id);
    if (drag?.moved && dragged) place(dragged, { wall: drag.wall, wallOffset: drag.wallOffset });
    setDrag(null);
  });
  // On the window, because a chip dragged onto the board remounts there.
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [dragging]);

  const chip = (a: HungArtwork) => (
    <Chip
      key={a.id}
      artwork={a}
      selected={selectedId === a.id}
      dragging={drag?.id === a.id}
      disabled={disabled}
      onSelect={() => setSelectedId(a.id)}
      onDragStart={() => {
        setSelectedId(a.id);
        setDrag({
          id: a.id,
          wall: a.wall ?? "north",
          wallOffset: a.wallOffset ?? 0.5,
          moved: false,
        });
      }}
      onNudge={(delta) => nudge(a, delta)}
    />
  );

  return (
    <div className="flex flex-col gap-3">
      {overflowing.length > 0 ? (
        <div className="flex items-start gap-2 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="flex flex-col gap-1">
            {overflowing.map((w) => (
              <span key={w.wall}>
                <strong>{WALL_LABEL[w.wall]} wall</strong> is over capacity: {w.count} works need ~
                {w.required.toFixed(1)}m on a ~{w.available.toFixed(1)}m wall, so they will overlap.
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <div
        ref={boardRef}
        className="relative mx-auto aspect-[4/3] w-full max-w-[560px] overflow-hidden rounded-xl bg-background select-none"
      >
        {WALLS.map((wall) => (
          <WallBand
            key={wall}
            wall={wall}
            overflow={overflowing.some((w) => w.wall === wall)}
            hasDoor={analysis?.walls.some((w) => w.wall === wall && w.hasDoor) ?? false}
            active={drag?.wall === wall}
          />
        ))}
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-center text-xs text-muted-foreground">
          <p>Floor</p>
          {analysis ? (
            <p className="mt-1">
              {analysis.width.toFixed(1)}m × {analysis.depth.toFixed(1)}m
            </p>
          ) : null}
        </div>

        {onBoard.filter((a) => a.wall != null).map(chip)}
      </div>

      {unplaced.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <p className="text-sm text-muted-foreground">
            Auto-placed ({unplaced.length}). Drag onto a wall to hang precisely.
          </p>
          <div className="flex flex-wrap gap-2">{unplaced.map(chip)}</div>
        </div>
      ) : null}

      {selected ? (
        <PlacementControls
          key={selected.id}
          artwork={selected}
          disabled={disabled}
          onChange={(patch) => place(selected, patch)}
          onNudge={(delta) => nudge(selected, delta)}
        />
      ) : (
        <p className="text-sm text-muted-foreground">
          Select an artwork to move it to a wall, nudge its position, or resize it.
        </p>
      )}
    </div>
  );
}

function WallBand({
  wall,
  overflow,
  hasDoor,
  active,
}: {
  wall: WallId;
  overflow: boolean;
  hasDoor: boolean;
  active: boolean;
}) {
  const horizontal = wall === "north" || wall === "south";
  const base =
    "absolute flex items-center justify-center bg-secondary text-muted-foreground text-xs transition-colors";
  const pos =
    wall === "north"
      ? "inset-x-0 top-0 h-10"
      : wall === "south"
        ? "inset-x-0 bottom-0 h-10"
        : wall === "west"
          ? "inset-y-0 left-0 w-10"
          : "inset-y-0 right-0 w-10";
  return (
    <div
      className={cn(
        base,
        pos,
        active && "bg-accent",
        overflow && "bg-destructive/15 text-destructive",
      )}
    >
      <span className={cn(!horizontal && "[writing-mode:vertical-rl]")}>
        {WALL_LABEL[wall]}
        {hasDoor ? " · door" : ""}
      </span>
    </div>
  );
}

function Chip({
  artwork,
  selected,
  dragging,
  disabled,
  onSelect,
  onDragStart,
  onNudge,
}: {
  artwork: HungArtwork;
  selected: boolean;
  dragging: boolean;
  disabled: boolean;
  onSelect: () => void;
  onDragStart: () => void;
  onNudge: (delta: number) => void;
}) {
  const { wall, wallOffset, title } = artwork;
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={selected}
      disabled={disabled}
      style={wall ? chipStyle(wall, wallOffset ?? 0.5) : undefined}
      className={cn(
        "grid size-11 shrink-0 touch-none place-items-center overflow-hidden rounded-lg bg-background outline-none",
        wall && "absolute z-10",
        !disabled && "cursor-grab active:cursor-grabbing",
        selected && "outline-2 -outline-offset-2 outline-foreground",
        dragging && "opacity-70 outline-2 -outline-offset-2 outline-ring",
      )}
      onPointerDown={(e) => {
        e.preventDefault();
        onDragStart();
      }}
      onClick={onSelect}
      onKeyDown={(e) => {
        const back = e.key === "ArrowLeft" || e.key === "ArrowUp";
        if (!back && e.key !== "ArrowRight" && e.key !== "ArrowDown") return;
        e.preventDefault();
        onNudge(back ? -OFFSET_STEP : OFFSET_STEP);
      }}
    >
      {artwork.thumbnailUrl ? (
        <ArtworkThumb artwork={artwork} className="size-full rounded-none" />
      ) : (
        <span className="px-1 text-center text-[10px] leading-tight text-muted-foreground">
          {title.slice(0, 12)}
        </span>
      )}
    </button>
  );
}

function PlacementControls({
  artwork,
  disabled,
  onChange,
  onNudge,
}: {
  artwork: HungArtwork;
  disabled: boolean;
  onChange: (patch: PlacementPatch) => void;
  onNudge: (delta: number) => void;
}) {
  const wallOffset = artwork.wallOffset ?? 0.5;

  return (
    <div className="flex flex-col gap-4 rounded-xl bg-background p-4">
      <div className="flex items-center gap-2">
        <ArtworkThumb artwork={artwork} className="size-10" />
        <p className="min-w-0 flex-1 truncate text-sm">{artwork.title}</p>
      </div>

      <FormField label="Wall">
        <div className="flex flex-wrap gap-1">
          {WALLS.map((wall) => (
            <Button
              key={wall}
              size="sm"
              variant={artwork.wall === wall ? "secondary" : "outline"}
              disabled={disabled}
              onClick={() => onChange({ wall, wallOffset })}
            >
              {WALL_LABEL[wall]}
            </Button>
          ))}
          <Button
            size="sm"
            variant={artwork.wall == null ? "secondary" : "ghost"}
            disabled={disabled}
            onClick={() => onChange({ wall: null })}
          >
            Auto
          </Button>
        </div>
      </FormField>

      <div className="flex flex-wrap items-end gap-4">
        <FormField label={`Position along wall (${Math.round(wallOffset * 100)}%)`}>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Move toward start of wall"
              disabled={disabled || artwork.wall == null}
              onClick={() => onNudge(-OFFSET_STEP)}
            >
              <ChevronLeft />
            </Button>
            <Button
              variant="outline"
              size="icon-sm"
              aria-label="Move toward end of wall"
              disabled={disabled || artwork.wall == null}
              onClick={() => onNudge(OFFSET_STEP)}
            >
              <ChevronRight />
            </Button>
          </div>
        </FormField>

        <FormField id="placement-scale" label="Scale">
          <ScaleInput
            key={artwork.scale}
            scale={artwork.scale}
            disabled={disabled}
            onSave={(scale) => onChange({ scale })}
          />
        </FormField>
      </div>
    </div>
  );
}

/** Saves on blur or Enter, not per keystroke. Keyed by the saved scale on its own:
 * remounting the buttons beside it on blur would swallow the click that caused it. */
function ScaleInput({
  scale,
  disabled,
  onSave,
}: {
  scale: number | null;
  disabled: boolean;
  onSave: (scale: number | null) => void;
}) {
  const [draft, setDraft] = useState(scale?.toString() ?? "");
  const save = () => {
    const typed = Number.parseFloat(draft);
    if (draft.trim() && Number.isNaN(typed)) return;
    const next = Number.isNaN(typed) ? null : Math.min(5, Math.max(0.1, typed));
    if (next !== scale) onSave(next);
  };
  return (
    <Input
      id="placement-scale"
      type="number"
      min={0.1}
      max={5}
      step={0.1}
      placeholder="1.0"
      className="w-24"
      disabled={disabled}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}
