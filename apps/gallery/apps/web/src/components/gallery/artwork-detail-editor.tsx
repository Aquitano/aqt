import { Button } from "@aqt/ui/components/button";
import { Skeleton } from "@aqt/ui/components/skeleton";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { toast } from "sonner";

import { apiImageUrl } from "@/utils/api-image-url";
import { type RouterOutputs, useTRPC } from "@/utils/trpc";

import { ArtistDialog, type ArtistRow } from "./artist-dialog";
import { ArtworkEditor, type ArtworkFormValues, type CustomFieldRow } from "./artwork-editor";
import { ConfirmDialog } from "./confirm-dialog";

type ArtworkDetail = NonNullable<RouterOutputs["artworks"]["get"]>;
type Draft = { form: ArtworkFormValues; customFields: CustomFieldRow[] };

function toDraft(data: ArtworkDetail): Draft {
  const { artwork } = data;
  return {
    form: {
      title: artwork.title,
      artist: artwork.artist ?? "",
      artistId: artwork.artistId ?? "",
      artworkType: artwork.artworkType,
      year: artwork.year ?? "",
      medium: artwork.medium ?? "",
      dimensions: artwork.dimensions ?? "",
      seenAt: artwork.seenAt ? new Date(artwork.seenAt).toISOString().slice(0, 10) : "",
      rating: artwork.rating ?? 0,
      review: artwork.review ?? "",
      thoughts: artwork.thoughts ?? "",
      description: artwork.description ?? "",
      story: artwork.story ?? "",
      funFacts: (artwork.funFacts ?? []).join("\n"),
      sourceUrl: artwork.sourceUrl ?? "",
      tags: data.tags.map((tag) => tag.name),
    },
    customFields: data.customFields.map((field) => ({
      id: crypto.randomUUID(),
      label: field.label,
      value: field.value,
    })),
  };
}

/** Row ids are client-only, so they must not count as a change. */
function fingerprint(draft: Draft) {
  return JSON.stringify({
    form: draft.form,
    customFields: draft.customFields.map(({ label, value }) => ({
      label,
      value,
    })),
  });
}

export function ArtworkDetailEditor({ artworkId }: { artworkId: string }) {
  const trpc = useTRPC();
  const detail = useQuery(trpc.artworks.get.queryOptions({ artworkId }));

  if (detail.isLoading) return <EditorSkeleton />;
  if (!detail.data) {
    return (
      <div className="mx-auto max-w-md pt-32 text-center">
        <h1 className="text-2xl font-semibold tracking-[-0.02em]">
          This artwork isn't in your archive.
        </h1>
        <p className="mt-2 text-[15px] leading-relaxed text-muted-foreground">
          Only the curator who imported a work can open and edit it here. It may belong to someone
          else, or it has been deleted.
        </p>
        <Button
          className="mt-6"
          variant="outline"
          nativeButton={false}
          render={<Link to="/explore" />}
        >
          <ArrowLeft />
          Back to explore
        </Button>
      </div>
    );
  }
  return <LoadedEditor key={artworkId} artworkId={artworkId} detail={detail.data} />;
}

/** The draft starts from the first load only, so a background refetch can't
 * overwrite edits in progress. */
function LoadedEditor({ artworkId, detail }: { artworkId: string; detail: ArtworkDetail }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const artists = useQuery(trpc.artists.list.queryOptions());
  const updateArtwork = useMutation(trpc.artworks.update.mutationOptions());
  const setCustomFields = useMutation(trpc.artworks.setCustomFields.mutationOptions());
  const setTags = useMutation(trpc.tags.setArtworkTags.mutationOptions());
  const deleteArtwork = useMutation(trpc.artworks.delete.mutationOptions());

  const [saved, setSaved] = useState(() => toDraft(detail));
  const [draft, setDraft] = useState(saved);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [artistDialog, setArtistDialog] = useState<{ open: boolean; artist: ArtistRow | null }>({
    open: false,
    artist: null,
  });

  const dirty = fingerprint(draft) !== fingerprint(saved);
  const saving = updateArtwork.isPending || setCustomFields.isPending || setTags.isPending;
  const patchForm = (patch: Partial<ArtworkFormValues>) =>
    setDraft((prev) => ({ ...prev, form: { ...prev.form, ...patch } }));

  const discard = () => {
    const current = toDraft(detail);
    setSaved(current);
    setDraft(current);
  };

  const save = async () => {
    // Ignore re-entrant calls so two save sequences can't interleave the
    // delete-then-insert tag/field writes.
    if (saving) return;
    const { form, customFields } = draft;
    try {
      await updateArtwork.mutateAsync({
        artworkId,
        title: form.title,
        artist: form.artist || null,
        artistId: form.artistId || null,
        artworkType: form.artworkType,
        year: form.year || null,
        medium: form.medium || null,
        dimensions: form.dimensions || null,
        seenAt: form.seenAt || null,
        rating: form.rating || null,
        review: form.review || null,
        thoughts: form.thoughts || null,
        description: form.description || null,
        story: form.story || null,
        funFacts: form.funFacts
          .split("\n")
          .map((fact) => fact.trim())
          .filter(Boolean),
        sourceUrl: form.sourceUrl || null,
      });
      await setCustomFields.mutateAsync({
        artworkId,
        fields: customFields
          .filter((field) => field.label.trim())
          .map((field, position) => ({
            label: field.label,
            value: field.value,
            position,
          })),
      });
      await setTags.mutateAsync({ artworkId, tagNames: form.tags });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn't save");
      return;
    }
    setSaved(draft);
    await Promise.all([
      queryClient.invalidateQueries(trpc.artworks.pathFilter()),
      queryClient.invalidateQueries(trpc.tags.pathFilter()),
      queryClient.invalidateQueries(trpc.exhibitions.pathFilter()),
    ]);
    toast.success("Artwork saved");
  };

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "s") {
      event.preventDefault();
      void save();
    }
  });
  useEffect(() => {
    if (!dirty) return;
    const onLeave = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("beforeunload", onLeave);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("beforeunload", onLeave);
    };
  }, [dirty]);

  const remove = async () => {
    await deleteArtwork.mutateAsync({ artworkId });
    setConfirmDelete(false);
    await Promise.all([
      queryClient.invalidateQueries(trpc.artworks.pathFilter()),
      queryClient.invalidateQueries(trpc.exhibitions.pathFilter()),
    ]);
    toast.success("Artwork deleted");
    await navigate({ to: "/explore" });
  };

  const imageUrl = apiImageUrl(detail.image?.originalUrl);
  const asset = detail.mediaAssets[0];

  return (
    <>
      <ArtworkEditor
        image={
          imageUrl
            ? {
                url: imageUrl,
                width: asset?.width ?? detail.artwork.imageWidth,
                height: asset?.height ?? detail.artwork.imageHeight,
              }
            : null
        }
        form={draft.form}
        onFormChange={patchForm}
        customFields={draft.customFields}
        onCustomFieldsChange={(customFields) => setDraft((prev) => ({ ...prev, customFields }))}
        artists={artists.data ?? []}
        onEditArtist={(artist) => setArtistDialog({ open: true, artist })}
        dirty={dirty}
        saving={saving}
        onSave={() => void save()}
        onDiscard={discard}
        onDelete={() => setConfirmDelete(true)}
      />
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete this artwork?"
        description={`“${draft.form.title || "Untitled artwork"}” will be permanently removed from your archive and any galleries it hangs in. This can't be undone.`}
        confirmLabel="Delete artwork"
        pending={deleteArtwork.isPending}
        onConfirm={() => void remove()}
      />
      <ArtistDialog
        {...artistDialog}
        onOpenChange={(open) => setArtistDialog((prev) => ({ ...prev, open }))}
        onCreated={(artistId) => patchForm({ artistId })}
        onDeleted={(id) => {
          if (draft.form.artistId === id) patchForm({ artistId: "" });
        }}
      />
    </>
  );
}

function EditorSkeleton() {
  return (
    <div className="mx-auto grid max-w-[1480px] gap-10 pt-3 lg:grid-cols-[minmax(0,1fr)_minmax(380px,460px)] lg:gap-16">
      <div className="flex min-h-[46svh] items-center justify-center lg:h-[calc(100svh-108px)]">
        <Skeleton className="aspect-[4/5] h-[70%] max-w-full" />
      </div>
      <div className="flex flex-col gap-4 pt-14">
        <Skeleton className="h-3 w-40" />
        <Skeleton className="h-9 w-4/5" />
        <Skeleton className="mt-8 h-9 w-full" />
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    </div>
  );
}
