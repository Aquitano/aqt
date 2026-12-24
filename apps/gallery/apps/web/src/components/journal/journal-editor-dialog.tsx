import { Button } from "@aqt/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@aqt/ui/components/dialog";
import { Input } from "@aqt/ui/components/input";
import { NativeSelect, NativeSelectOption } from "@aqt/ui/components/native-select";
import { Textarea } from "@aqt/ui/components/textarea";
import { cn } from "@aqt/ui/lib/utils";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { LockKeyhole } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { ArtworkPicker } from "@/components/gallery/artwork-picker";
import { ArtworkSequence } from "@/components/gallery/artwork-sequence";
import { ConfirmDialog } from "@/components/gallery/confirm-dialog";
import { EmptyNote } from "@/components/gallery/empty-note";
import { FormField } from "@/components/gallery/form-field";
import { reorder } from "@/components/gallery/reorder";
import { ARTWORK_TYPES, type ArtworkCard } from "@/components/gallery/types";
import { type RouterOutputs, useTRPC } from "@/utils/trpc";

type Collection = RouterOutputs["journal"]["collections"]["list"][number];

export type JournalEditor =
  | { kind: "visit"; id: string; name: string; artworkIds: string[] }
  | ({ kind: "collection" } & Collection);

type Draft = Omit<Collection, "id" | "description"> & { description: string };

function toDraft(editor: JournalEditor): Draft {
  if (editor.kind === "collection") {
    const { name, description, artworkIds, artworkNotes, coverArtworkId } = editor;
    return { name, description: description ?? "", artworkIds, artworkNotes, coverArtworkId };
  }
  return {
    name: editor.name,
    description: "",
    artworkIds: editor.artworkIds,
    artworkNotes: {},
    coverArtworkId: null,
  };
}

/** What a save would send. The works of a visit have no order to change. */
function toSave(kind: JournalEditor["kind"], draft: Draft) {
  return {
    name: draft.name.trim(),
    description: draft.description.trim() || null,
    artworkIds: kind === "visit" ? draft.artworkIds.toSorted() : draft.artworkIds,
    notes: Object.fromEntries(
      draft.artworkIds.map((id) => [id, draft.artworkNotes[id]?.trim() ?? ""]),
    ),
    coverArtworkId: draft.coverArtworkId,
  };
}

export function JournalEditorDialog({
  editor,
  archive,
  onClose,
}: {
  editor: JournalEditor;
  archive: ArtworkCard[];
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const setVisitArtworks = useMutation(trpc.journal.visits.setArtworks.mutationOptions());
  const saveCollection = useMutation(trpc.journal.collections.save.mutationOptions());
  const [saved, setSaved] = useState(() => toDraft(editor));
  const [draft, setDraft] = useState(saved);
  const [closeRequested, setCloseRequested] = useState(false);

  const isCollection = editor.kind === "collection";
  const { artworkIds } = draft;
  const isDirty =
    JSON.stringify(toSave(editor.kind, draft)) !== JSON.stringify(toSave(editor.kind, saved));
  const isSaving = saveCollection.isPending || setVisitArtworks.isPending;
  const blocker = useBlocker({
    shouldBlockFn: () => isDirty,
    enableBeforeUnload: isDirty,
    disabled: !isDirty,
    withResolver: true,
  });

  const patch = (changes: Partial<Draft>) => setDraft((prev) => ({ ...prev, ...changes }));

  const toggleArtwork = (id: string) =>
    patch(
      artworkIds.includes(id)
        ? {
            artworkIds: artworkIds.filter((other) => other !== id),
            coverArtworkId: draft.coverArtworkId === id ? null : draft.coverArtworkId,
          }
        : { artworkIds: [...artworkIds, id] },
    );

  const save = async () => {
    try {
      if (isCollection) {
        await saveCollection.mutateAsync({
          collectionId: editor.id,
          ...toSave("collection", draft),
        });
      } else {
        await setVisitArtworks.mutateAsync({ visitId: editor.id, artworkIds });
      }
    } catch {
      // The global mutation handler shows the error; the draft stays open.
      return;
    }
    await queryClient.invalidateQueries(trpc.journal.pathFilter());
    setSaved(draft);
    toast.success(isCollection ? "Collection saved" : "Visit saved");
  };

  const requestClose = () => {
    if (isDirty) setCloseRequested(true);
    else onClose();
  };
  const keepEditing = () => {
    setCloseRequested(false);
    blocker.reset?.();
  };
  const discardChanges = () => {
    if (blocker.status === "blocked") blocker.proceed();
    else onClose();
  };

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) requestClose();
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="inset-x-0 top-auto bottom-0 left-0 flex h-[min(92dvh,56rem)] max-h-none w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden border-x-0 border-b-0 p-0 transition-[transform,opacity] duration-200 data-[ending-style]:translate-y-full data-[ending-style]:scale-100 data-[starting-style]:translate-y-full data-[starting-style]:scale-100 motion-reduce:transition-none sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:h-[min(88dvh,56rem)] sm:w-[calc(100%-3rem)] sm:max-w-6xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:border sm:data-[ending-style]:translate-y-[calc(-50%+1rem)] sm:data-[starting-style]:translate-y-[calc(-50%+1rem)]"
        >
          <DialogHeader className="shrink-0 border-b border-border/60 px-5 py-4 pr-5 sm:px-7">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0">
                <DialogTitle className="truncate text-xl tracking-tight">
                  {draft.name || editor.name}
                </DialogTitle>
                <DialogDescription className="mt-1">
                  {isCollection
                    ? "Sequence the exhibition, choose its cover, and add private notes."
                    : "Connect artworks from your archive to this visit."}
                </DialogDescription>
              </div>
              <p
                className={cn(
                  "flex items-center gap-2 text-xs before:size-1.5 before:rounded-full before:bg-current",
                  isDirty ? "font-medium text-foreground" : "text-muted-foreground",
                )}
                aria-live="polite"
              >
                {isDirty ? "Unsaved changes" : "All changes saved"}
              </p>
            </div>
          </DialogHeader>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-7">
            {isCollection ? (
              <div className="grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(20rem,0.8fr)]">
                <CollectionForm
                  draft={draft}
                  archive={archive}
                  onChange={patch}
                  onRemove={toggleArtwork}
                />
                <ArchivePicker
                  archive={archive}
                  selectedIds={artworkIds}
                  onToggle={toggleArtwork}
                  numbered
                />
              </div>
            ) : (
              <ArchivePicker archive={archive} selectedIds={artworkIds} onToggle={toggleArtwork} />
            )}
          </div>

          <DialogFooter className="shrink-0 border-t border-border/60 bg-background px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-7 sm:py-4">
            <Button variant="ghost" onClick={requestClose} disabled={isSaving}>
              Close
            </Button>
            <Button
              onClick={() => void save()}
              disabled={isSaving || !isDirty || !draft.name.trim()}
            >
              {isSaving ? "Saving…" : `Save ${artworkIds.length} works`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={closeRequested || blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open) keepEditing();
        }}
        title="Discard unsaved changes?"
        description="Your latest curation, notes, and cover choice have not been saved."
        cancelLabel="Keep editing"
        confirmLabel="Discard changes"
        onConfirm={discardChanges}
      />
    </>
  );
}

function CollectionForm({
  draft,
  archive,
  onChange,
  onRemove,
}: {
  draft: Draft;
  archive: ArtworkCard[];
  onChange: (changes: Partial<Draft>) => void;
  onRemove: (artworkId: string) => void;
}) {
  const archiveById = new Map(archive.map((artwork) => [artwork.id, artwork]));
  const works = draft.artworkIds.flatMap((id) => archiveById.get(id) ?? []);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <section className="grid gap-4 rounded-2xl bg-card p-5 sm:grid-cols-2">
        <FormField id="collection-name" label="Collection name">
          <Input
            id="collection-name"
            autoComplete="off"
            value={draft.name}
            onChange={(event) => onChange({ name: event.target.value })}
          />
        </FormField>
        <FormField id="collection-description" label="Description">
          <Input
            id="collection-description"
            autoComplete="off"
            value={draft.description}
            onChange={(event) => onChange({ description: event.target.value })}
          />
        </FormField>
        <div className="flex items-start gap-3 pt-1 sm:col-span-2">
          <LockKeyhole
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <div>
            <p className="text-sm font-medium">Private collection</p>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              Publishing is unavailable. Only your account can open this exhibition.
            </p>
          </div>
        </div>
      </section>

      <section aria-labelledby="sequence-heading">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <h3 id="sequence-heading" className="text-sm font-medium">
              Exhibition sequence
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">
              Drag works or use the arrow buttons to reorder them.
            </p>
          </div>
          <span className="text-xs text-muted-foreground tabular-nums">
            {works.length} selected
          </span>
        </div>
        {works.length > 0 ? (
          <ArtworkSequence
            artworks={works}
            coverArtworkId={draft.coverArtworkId}
            implicitCoverId={works[0]?.id}
            onMove={(id, targetId) =>
              onChange({ artworkIds: reorder(draft.artworkIds, id, targetId) })
            }
            onCover={(coverArtworkId) => onChange({ coverArtworkId })}
            onRemove={onRemove}
            renderDetails={({ id, title }) => (
              <Textarea
                aria-label={`Curatorial note for ${title}`}
                maxLength={1_000}
                rows={2}
                value={draft.artworkNotes[id] ?? ""}
                onChange={(event) =>
                  onChange({ artworkNotes: { ...draft.artworkNotes, [id]: event.target.value } })
                }
                placeholder="Add a private curatorial note…"
                className="mt-2 min-h-16 resize-y text-xs"
              />
            )}
          />
        ) : (
          <EmptyNote>Choose works from your archive to begin the exhibition.</EmptyNote>
        )}
      </section>
    </div>
  );
}

function ArchivePicker({
  archive,
  ...picker
}: { archive: ArtworkCard[] } & Pick<
  React.ComponentProps<typeof ArtworkPicker>,
  "selectedIds" | "onToggle" | "numbered"
>) {
  const [search, setSearch] = useState("");
  const [artworkType, setArtworkType] = useState("all");
  const query = search.trim().toLowerCase();
  const shown = archive.filter(
    (artwork) =>
      (artworkType === "all" || artwork.artworkType === artworkType) &&
      `${artwork.title}\n${artwork.artist ?? ""}`.toLowerCase().includes(query),
  );
  const types = ARTWORK_TYPES.filter(({ value }) =>
    archive.some((artwork) => artwork.artworkType === value),
  );
  return (
    <section
      aria-labelledby="archive-picker-heading"
      className="min-w-0 lg:sticky lg:top-0 lg:self-start"
    >
      <div className="flex items-end justify-between gap-4">
        <div>
          <h3 id="archive-picker-heading" className="text-sm font-medium">
            Your archive
          </h3>
          <p className="mt-1 text-xs text-muted-foreground">Select every work that belongs here.</p>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">{shown.length} shown</span>
      </div>
      <div className="mt-4 grid gap-2 sm:grid-cols-[1fr_10rem]">
        <Input
          type="search"
          aria-label="Search your archive"
          autoComplete="off"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search your archive…"
        />
        <NativeSelect
          aria-label="Filter by artwork type"
          className="w-full"
          value={artworkType}
          onChange={(event) => setArtworkType(event.target.value)}
        >
          <NativeSelectOption value="all">All work types</NativeSelectOption>
          {types.map(({ value, label }) => (
            <NativeSelectOption key={value} value={value}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <ArtworkPicker
        {...picker}
        artworks={shown}
        className="mt-4 max-h-[50dvh] overflow-y-auto overscroll-contain pr-1 lg:max-h-[62dvh]"
      />
      {shown.length === 0 ? <EmptyNote>No works match this search.</EmptyNote> : null}
    </section>
  );
}
