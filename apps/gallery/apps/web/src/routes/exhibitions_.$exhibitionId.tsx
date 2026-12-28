import { analyzeWorld, buildWorldLayout } from "@aqt/gallery-layout";
import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { NativeSelect, NativeSelectOption } from "@aqt/ui/components/native-select";
import { Textarea } from "@aqt/ui/components/textarea";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Check, Footprints, Plus, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ArtworkPicker } from "@/components/gallery/artwork-picker";
import { ConfirmDialog } from "@/components/gallery/confirm-dialog";
import { CosmosShell } from "@/components/gallery/cosmos-shell";
import { EmptyNote } from "@/components/gallery/empty-note";
import { FormField } from "@/components/gallery/form-field";
import { GalleryThemePanel } from "@/components/gallery/gallery-theme-panel";
import { useImportController } from "@/components/gallery/import-provider";
import { LintPanel, PublishButton } from "@/components/gallery/lint-panel";
import { WallEmptyState } from "@/components/gallery/masonry-wall";
import { RoomCard } from "@/components/gallery/room-card";
import { SectionLabel } from "@/components/gallery/section-label";
import {
  type CuratedExhibition,
  type ExhibitionCuration,
  type HungArtwork,
  type RoomView,
  useExhibitionCuration,
} from "@/components/gallery/use-exhibition-curation";
import { VisitStatsStrip } from "@/components/gallery/visit-stats-strip";
import { FloorPlan } from "@/components/museum/floor-plan";
import { type CuratedKind, KIND_LABEL } from "@/components/museum/types";
import { requireUser } from "@/functions/require-user";
import { useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/exhibitions_/$exhibitionId")({
  component: RouteComponent,
  beforeLoad: requireUser,
});

function RouteComponent() {
  const { exhibitionId } = Route.useParams();
  const [search, setSearch] = useState("");
  return (
    <CosmosShell active="explore" search={search} onSearch={setSearch}>
      <Studio key={exhibitionId} exhibitionId={exhibitionId} search={search} />
    </CosmosShell>
  );
}

function Studio({ exhibitionId, search }: { exhibitionId: string; search: string }) {
  const curation = useExhibitionCuration(exhibitionId);
  const { exhibition, rooms, busy } = curation;
  const trpc = useTRPC();
  const stats = useQuery({
    ...trpc.exhibitions.stats.queryOptions({ exhibitionId }),
    enabled: Boolean(exhibition?.isPublished),
  });
  // The room that the archive picker and an import add to.
  const [chosenRoomId, setChosenRoomId] = useState<string | null>(null);
  const activeRoom = rooms.find((room) => room.id === chosenRoomId) ?? rooms[0];
  const pickerRef = useRef<HTMLDivElement>(null);

  if (!curation.loaded) {
    return curation.failed ? (
      <WallEmptyState title="Could not load this exhibition.">
        <p>Reload the page to try again.</p>
      </WallEmptyState>
    ) : null;
  }
  if (!exhibition) {
    return (
      <WallEmptyState title="Exhibition not found.">
        <p>This exhibition may have been deleted, or it belongs to another account.</p>
        <Button
          className="mt-5"
          variant="outline"
          nativeButton={false}
          render={<Link to="/explore" search={{ view: "spaces" }} />}
        >
          ← Back to explore
        </Button>
      </WallEmptyState>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-6 pt-10">
      <StudioHeader exhibition={exhibition} curation={curation} />

      <VisitStatsStrip stats={stats.data} isPublished={exhibition.isPublished} />
      <LintPanel report={curation.lint} loading={curation.lintLoading} />
      <DetailsForm exhibition={exhibition} curation={curation} />

      <section className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-[-0.02em]">Theme</h2>
          <p className="text-sm text-muted-foreground">
            How the 3D rooms look when visitors walk through.
          </p>
        </div>
        <GalleryThemePanel
          theme={exhibition.theme}
          disabled={busy}
          onSave={(theme) => curation.update({ theme }, "Theme saved")}
        />
      </section>

      <section className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-2">
            <h2 className="text-lg font-semibold tracking-[-0.02em]">
              {rooms.length === 1 ? rooms[0]?.name : "Rooms"}
            </h2>
            {rooms.length === 1 ? null : (
              <span className="text-sm text-muted-foreground">{rooms.length} rooms</span>
            )}
          </div>
          <NewRoomForm curation={curation} onCreated={setChosenRoomId} />
        </div>
        <PlanSummary rooms={rooms} />
        {rooms.length === 0 ? (
          <EmptyNote>No rooms yet. Add a room above, then hang artworks in it.</EmptyNote>
        ) : null}
        {rooms.map((room) => (
          <RoomCard
            key={room.id}
            room={room}
            curation={curation}
            analyze={(artworks) => analyzeRoom(rooms, room.id, artworks)}
            isActiveTarget={activeRoom?.id === room.id}
            onAdd={() => {
              setChosenRoomId(room.id);
              pickerRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          />
        ))}
      </section>

      <div ref={pickerRef}>
        <ArchivePanel
          exhibitionName={exhibition.name}
          curation={curation}
          activeRoom={activeRoom}
          search={search}
        />
      </div>
    </div>
  );
}

/** Wall loads of one room for a candidate hang. The whole plan is analysed,
 * because door walls and cell sizes depend on the neighbours; a room split into
 * wings reports its first. */
function analyzeRoom(rooms: RoomView[], roomId: string, artworks: HungArtwork[]) {
  const candidate = rooms.map((room) => (room.id === roomId ? { ...room, artworks } : room));
  return analyzeWorld({ rooms: candidate }).find((a) => a.sourceId === roomId) ?? null;
}

function StudioHeader({
  exhibition,
  curation,
}: {
  exhibition: CuratedExhibition;
  curation: ExhibitionCuration;
}) {
  const navigate = useNavigate();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const remove = async () => {
    await curation.deleteExhibition();
    await navigate({ to: "/explore", search: { view: "spaces" } });
  };
  return (
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <SectionLabel>{KIND_LABEL[exhibition.kind]}</SectionLabel>
        <h1 className="mt-2 truncate text-3xl font-semibold tracking-[-0.03em]">
          {exhibition.name}
        </h1>
        {exhibition.tagline ? (
          <p className="mt-2 text-sm text-muted-foreground">{exhibition.tagline}</p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          nativeButton={false}
          render={<Link to="/museum/$slug" params={{ slug: exhibition.slug }} />}
        >
          <Footprints />
          Walk in 3D
        </Button>
        <PublishButton
          isPublished={exhibition.isPublished}
          report={curation.lint}
          disabled={curation.busy}
          onToggle={() => curation.update({ isPublished: !exhibition.isPublished })}
        />
        <Button
          variant="destructive"
          disabled={curation.busy}
          onClick={() => setConfirmDelete(true)}
        >
          <Trash2 data-icon="inline-start" />
          Delete
        </Button>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete "${exhibition.name}" and all its rooms?`}
        description="The artworks themselves are kept."
        confirmLabel="Delete exhibition"
        pending={curation.busy}
        onConfirm={() => void remove()}
      />
    </div>
  );
}

function DetailsForm({
  exhibition,
  curation,
}: {
  exhibition: CuratedExhibition;
  curation: ExhibitionCuration;
}) {
  const [details, setDetails] = useState({
    name: exhibition.name,
    tagline: exhibition.tagline ?? "",
    description: exhibition.description ?? "",
    kind: exhibition.kind,
  });
  const name = details.name.trim();
  return (
    <section className="flex flex-col gap-4 rounded-2xl bg-card p-5">
      <h2 className="text-lg font-semibold tracking-[-0.02em]">Details</h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <FormField id="detail-name" label="Name">
          <Input
            id="detail-name"
            value={details.name}
            onChange={(e) => setDetails({ ...details, name: e.target.value })}
          />
        </FormField>
        <FormField id="detail-tagline" label="Tagline">
          <Input
            id="detail-tagline"
            value={details.tagline}
            onChange={(e) => setDetails({ ...details, tagline: e.target.value })}
          />
        </FormField>
        <FormField id="detail-description" label="Description" className="sm:col-span-2">
          <Textarea
            id="detail-description"
            rows={2}
            value={details.description}
            onChange={(e) => setDetails({ ...details, description: e.target.value })}
          />
        </FormField>
        <FormField id="detail-kind" label="Shown in the lobby as">
          <NativeSelect
            id="detail-kind"
            className="w-full"
            value={details.kind}
            onChange={(e) => setDetails({ ...details, kind: e.target.value as CuratedKind })}
          >
            {Object.entries(KIND_LABEL).map(([kind, label]) => (
              <NativeSelectOption key={kind} value={kind}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FormField>
        <div className="flex items-end">
          <Button
            disabled={curation.busy || !name}
            onClick={() =>
              void curation.update(
                {
                  name,
                  tagline: details.tagline.trim() || null,
                  description: details.description.trim() || null,
                  kind: details.kind,
                },
                "Details saved",
              )
            }
          >
            Save details
          </Button>
        </div>
      </div>
    </section>
  );
}

function NewRoomForm({
  curation,
  onCreated,
}: {
  curation: ExhibitionCuration;
  onCreated: (roomId: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const name = draft.trim();
  const submit = async () => {
    if (!name) return;
    const created = await curation.addRoom(name);
    setDraft("");
    if (created) onCreated(created.id);
  };
  return (
    <div className="flex items-center gap-2">
      <Input
        value={draft}
        placeholder="New room name"
        className="w-48"
        disabled={curation.busy}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
        }}
      />
      <Button size="sm" disabled={curation.busy || !name} onClick={() => void submit()}>
        <Plus data-icon="inline-start" />
        Add room
      </Button>
    </div>
  );
}

function PlanSummary({ rooms }: { rooms: RoomView[] }) {
  const world = buildWorldLayout({ rooms });
  if (world.paintings.length === 0) return null;
  const singleRoom = rooms.length === 1;
  return (
    <div className="flex flex-wrap items-start gap-5 rounded-2xl bg-card p-5">
      <FloorPlan world={world} maxWidth={320} maxHeight={220} showRoomNumbers={!singleRoom} />
      <div className="flex min-w-48 flex-1 flex-col gap-1.5">
        <p className="text-sm font-medium">Floor plan</p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {singleRoom
            ? "Each dot is a hung artwork. A room with more works than two walls can hold splits into wings automatically."
            : "Rooms are numbered in visiting order and connected by the gold doorways; each dot is a hung artwork. Rooms with more works than two walls can hold split into wings automatically."}
        </p>
        <p className="text-xs text-muted-foreground">
          {world.rooms.length} {world.rooms.length === 1 ? "room" : "rooms"} ·{" "}
          {world.paintings.length} artworks hung
        </p>
      </div>
    </div>
  );
}

function ArchivePanel({
  exhibitionName,
  curation,
  activeRoom,
  search,
}: {
  exhibitionName: string;
  curation: ExhibitionCuration;
  activeRoom: RoomView | undefined;
  search: string;
}) {
  const { openImport, setImportTarget } = useImportController();
  const [selected, setSelected] = useState<string[]>([]);
  const { available, addToRoom, busy } = curation;
  const singleRoom = curation.rooms.length === 1;
  const query = search.trim().toLowerCase();
  const shown = available.filter((a) =>
    `${a.title}\n${a.artist ?? ""}`.toLowerCase().includes(query),
  );

  // While the studio is open, the header's import and the `i` shortcut hang
  // straight into the active room.
  const roomId = activeRoom?.id;
  const label = singleRoom ? exhibitionName : `${exhibitionName} · ${activeRoom?.name ?? ""}`;
  useEffect(() => {
    if (!roomId) return;
    setImportTarget({ label, onImported: (ids) => addToRoom(roomId, ids) });
    return () => setImportTarget(null);
  }, [roomId, label, addToRoom, setImportTarget]);

  const importButton = (
    <Button variant="outline" size="sm" onClick={openImport}>
      <Upload data-icon="inline-start" />
      Import artworks
    </Button>
  );

  return (
    <section className="flex flex-col gap-4 rounded-2xl bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="text-lg font-semibold tracking-[-0.02em]">
            {activeRoom
              ? singleRoom
                ? "Add from your archive"
                : `Add to "${activeRoom.name}"`
              : "Your archive"}
          </h2>
          <p className="text-sm text-muted-foreground">
            {activeRoom
              ? "Tap to select. Adding an artwork publishes it so it can appear in the exhibition."
              : "Add a room first, then pick artworks to hang in it."}
            {singleRoom || !activeRoom ? null : " Each artwork hangs in one room."}
          </p>
        </div>
        {selected.length > 0 && activeRoom ? (
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setSelected([])}>
              Clear
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                setSelected([]);
                addToRoom(
                  activeRoom.id,
                  available.filter((a) => selected.includes(a.id)).map((a) => a.id),
                );
              }}
            >
              <Check data-icon="inline-start" />
              Add {selected.length}
              {singleRoom ? "" : ` to "${activeRoom.name}"`}
            </Button>
          </div>
        ) : (
          importButton
        )}
      </div>
      {curation.archiveLoaded && available.length === 0 ? (
        <EmptyNote action={importButton}>
          {curation.rooms.some((r) => r.artworks.length > 0)
            ? "Every artwork you can hang is already in this exhibition."
            : "Nothing to hang yet. Import artworks to get started."}
        </EmptyNote>
      ) : null}
      {available.length > 0 && shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">No artworks match “{search}”.</p>
      ) : null}
      <ArtworkPicker
        artworks={shown}
        selectedIds={selected}
        disabled={!activeRoom}
        onToggle={(id) =>
          setSelected((prev) =>
            prev.includes(id) ? prev.filter((other) => other !== id) : [...prev, id],
          )
        }
      />
    </section>
  );
}
