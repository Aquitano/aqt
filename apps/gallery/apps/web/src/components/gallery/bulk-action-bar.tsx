import { Button } from "@aqt/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@aqt/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@aqt/ui/components/dropdown-menu";
import { Input } from "@aqt/ui/components/input";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LandPlot, Shapes, Tag, Trash2, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useTRPC } from "@/utils/trpc";

import { ConfirmDialog } from "./confirm-dialog";
import { FormField } from "./form-field";
import { ARTWORK_TYPES, type ArtworkCard, type ArtworkType } from "./types";
import { isCurated } from "./use-exhibition-curation";

/**
 * Floating toolbar for acting on a selection of artworks at once. Tagging and
 * deletion fan out one call per artwork: tags must merge with each work's
 * existing set, and delete has no batch endpoint. Another curator's work can
 * only be hung, so the editing actions disappear once one is selected.
 */
export function BulkActionBar({
  selected,
  onClear,
}: {
  selected: ArtworkCard[];
  onClear: () => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const bulkUpdate = useMutation(trpc.artworks.bulkUpdate.mutationOptions());
  const setTags = useMutation(trpc.tags.setArtworkTags.mutationOptions());
  const deleteArtwork = useMutation(trpc.artworks.delete.mutationOptions());
  const exhibitions = useQuery(trpc.exhibitions.mine.queryOptions());
  const appendToRoom = useMutation(trpc.exhibitions.appendRoomArtworks.mutationOptions());
  const [dialog, setDialog] = useState<"tag" | "delete" | null>(null);
  const [tagValue, setTagValue] = useState("");

  const artworkIds = selected.map((card) => card.id);
  const count = selected.length;
  const works = `${count} ${count === 1 ? "work" : "works"}`;
  const busy =
    bulkUpdate.isPending || setTags.isPending || deleteArtwork.isPending || appendToRoom.isPending;
  const editable = selected.every((card) => card.isOwn);
  // One flat target per room: a one-room exhibition reads as itself, a
  // multi-room one lists each room.
  const roomTargets = (exhibitions.data ?? []).filter(isCurated).flatMap((e) =>
    e.rooms.map((room) => ({
      roomId: room.id,
      label: e.rooms.length === 1 ? e.name : `${e.name} · ${room.name}`,
    })),
  );

  const finish = async (message: string, failed = 0) => {
    await queryClient.invalidateQueries();
    setDialog(null);
    onClear();
    if (failed === 0) toast.success(message);
    else toast.error(`${message}; ${failed} failed`);
  };

  /** One failed write must not stop the rest, nor hide what did go through. */
  const forEachSelected = async (verb: string, write: (card: ArtworkCard) => Promise<unknown>) => {
    const results = await Promise.allSettled(selected.map(write));
    const failed = results.filter((r) => r.status === "rejected").length;
    await finish(
      failed === 0 ? `${verb} ${works}` : `${verb} ${count - failed} of ${count}`,
      failed,
    );
  };

  const setType = async (artworkType: ArtworkType) => {
    await bulkUpdate.mutateAsync({
      artworks: artworkIds.map((artworkId) => ({ artworkId, artworkType })),
    });
    await finish(`Set type on ${works}`);
  };

  const hangIn = async ({ roomId, label }: { roomId: string; label: string }) => {
    await appendToRoom.mutateAsync({ roomId, artworkIds });
    await finish(`Hung ${works} in ${label}`);
  };

  const addTag = async () => {
    const name = tagValue.trim();
    if (!name) return;
    await forEachSelected("Tagged", async (card) => {
      const names = card.tags.map((tag) => tag.name);
      if (names.some((existing) => existing.toLowerCase() === name.toLowerCase())) return;
      await setTags.mutateAsync({ artworkId: card.id, tagNames: [...names, name] });
    });
    setTagValue("");
  };

  return (
    <>
      <div className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-full bg-popover/95 py-2 pr-2 pl-4 text-popover-foreground shadow-2xl backdrop-blur-md">
        <span className="px-1 text-sm font-medium tabular-nums">{count} selected</span>

        {editable ? (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="sm" disabled={busy} />}>
                <Shapes />
                Set type
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" className="min-w-40">
                {ARTWORK_TYPES.map((type) => (
                  <DropdownMenuItem key={type.value} onClick={() => void setType(type.value)}>
                    {type.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>

            <Button variant="outline" size="sm" disabled={busy} onClick={() => setDialog("tag")}>
              <Tag data-icon="inline-start" />
              Add tag
            </Button>
          </>
        ) : null}

        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="outline" size="sm" disabled={busy} />}>
            <LandPlot />
            Add to exhibition
          </DropdownMenuTrigger>
          <DropdownMenuContent align="center" className="max-h-72 min-w-48">
            {roomTargets.length === 0 ? (
              <DropdownMenuItem disabled>No exhibitions yet</DropdownMenuItem>
            ) : (
              roomTargets.map((target) => (
                <DropdownMenuItem key={target.roomId} onClick={() => void hangIn(target)}>
                  {target.label}
                </DropdownMenuItem>
              ))
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {editable ? (
          <Button
            variant="destructive"
            size="sm"
            disabled={busy}
            onClick={() => setDialog("delete")}
          >
            <Trash2 data-icon="inline-start" />
            Delete
          </Button>
        ) : null}

        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Clear selection"
          disabled={busy}
          onClick={onClear}
        >
          <X />
        </Button>
      </div>

      <Dialog open={dialog === "tag"} onOpenChange={(open) => setDialog(open ? "tag" : null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Add a tag</DialogTitle>
            <DialogDescription>
              Adds this tag to {count} selected {count === 1 ? "work" : "works"}, keeping their
              existing tags.
            </DialogDescription>
          </DialogHeader>
          <FormField id="bulk-tag" label="Tag">
            <Input
              id="bulk-tag"
              autoFocus
              value={tagValue}
              placeholder="e.g. Impressionism"
              onChange={(event) => setTagValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void addTag();
              }}
            />
          </FormField>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDialog(null)} disabled={setTags.isPending}>
              Cancel
            </Button>
            <Button onClick={() => void addTag()} disabled={setTags.isPending || !tagValue.trim()}>
              Add tag
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={dialog === "delete"}
        onOpenChange={(open) => setDialog(open ? "delete" : null)}
        title={`Delete ${count} ${count === 1 ? "artwork" : "artworks"}?`}
        description={`The selected ${count === 1 ? "artwork" : "artworks"} will be permanently removed from your archive and any exhibitions they hang in. This can't be undone.`}
        confirmLabel="Delete"
        pending={deleteArtwork.isPending}
        onConfirm={() =>
          void forEachSelected("Deleted", ({ id }) => deleteArtwork.mutateAsync({ artworkId: id }))
        }
      />
    </>
  );
}
