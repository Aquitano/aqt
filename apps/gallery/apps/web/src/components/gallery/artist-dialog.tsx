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
import { Textarea } from "@aqt/ui/components/textarea";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { type RouterOutputs, useTRPC } from "@/utils/trpc";

import { FormField } from "./form-field";

export type ArtistRow = RouterOutputs["artists"]["list"][number];

type ArtistDialogProps = {
  /** The caller's own artist to edit; null creates one. */
  artist: ArtistRow | null;
  onCreated: (id: string) => void;
  onDeleted: (id: string) => void;
};

export function ArtistDialog({
  open,
  onOpenChange,
  ...form
}: ArtistDialogProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(90svh,46rem)] flex-col sm:max-w-lg">
        <ArtistForm {...form} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function toYear(value: string) {
  const year = value.trim() ? Math.trunc(Number(value)) : Number.NaN;
  return Number.isFinite(year) ? year : null;
}

function ArtistForm({
  artist,
  onCreated,
  onDeleted,
  onClose,
}: ArtistDialogProps & { onClose: () => void }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const createArtist = useMutation(trpc.artists.create.mutationOptions());
  const updateArtist = useMutation(trpc.artists.update.mutationOptions());
  const deleteArtist = useMutation(trpc.artists.delete.mutationOptions());
  const [form, setForm] = useState({
    name: artist?.name ?? "",
    nationality: artist?.nationality ?? "",
    birthYear: artist?.birthYear?.toString() ?? "",
    deathYear: artist?.deathYear?.toString() ?? "",
    portraitUrl: artist?.portraitUrl ?? "",
    bio: artist?.bio ?? "",
  });
  const [portraitError, setPortraitError] = useState<string | null>(null);
  const busy = createArtist.isPending || updateArtist.isPending || deleteArtist.isPending;

  const field = (key: keyof typeof form) => ({
    id: `artist-${key}`,
    value: form[key],
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm({ ...form, [key]: event.target.value }),
  });

  const submit = async () => {
    const portraitUrl = form.portraitUrl.trim();
    if (portraitUrl && !(/^https?:/i.test(portraitUrl) && URL.canParse(portraitUrl))) {
      setPortraitError("Enter a full http(s) URL, e.g. https://example.com/portrait.jpg");
      return;
    }
    setPortraitError(null);
    const values = {
      name: form.name.trim(),
      bio: form.bio.trim() || null,
      nationality: form.nationality.trim() || null,
      birthYear: toYear(form.birthYear),
      deathYear: toYear(form.deathYear),
      portraitUrl: portraitUrl || null,
    };
    if (artist) {
      await updateArtist.mutateAsync({ artistId: artist.id, ...values });
      toast.success("Artist updated");
    } else {
      const created = await createArtist.mutateAsync(values);
      toast.success("Artist created");
      if (created) onCreated(created.id);
    }
    await queryClient.invalidateQueries();
    onClose();
  };

  const remove = async (artistId: string) => {
    await deleteArtist.mutateAsync({ artistId });
    await queryClient.invalidateQueries();
    toast.success("Artist deleted");
    onDeleted(artistId);
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{artist ? "Edit artist" : "New artist"}</DialogTitle>
        <DialogDescription>
          Bio, dates and nationality appear on the artist's wall in the 3D museum.
        </DialogDescription>
      </DialogHeader>
      <div className="-m-1 flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain p-1">
        <FormField id="artist-name" label="Name">
          <Input autoFocus {...field("name")} />
        </FormField>
        <div className="grid grid-cols-3 gap-3">
          <FormField id="artist-nationality" label="Nationality">
            <Input {...field("nationality")} />
          </FormField>
          <FormField id="artist-birthYear" label="Born">
            <Input inputMode="numeric" placeholder="1853" {...field("birthYear")} />
          </FormField>
          <FormField id="artist-deathYear" label="Died">
            <Input inputMode="numeric" placeholder="1890" {...field("deathYear")} />
          </FormField>
        </div>
        <FormField id="artist-portraitUrl" label="Portrait URL" error={portraitError}>
          <Input placeholder="https://…" {...field("portraitUrl")} />
        </FormField>
        <FormField id="artist-bio" label="Bio">
          <Textarea className="max-h-48" {...field("bio")} />
        </FormField>
      </div>
      <DialogFooter className="sm:justify-between">
        {artist ? (
          <Button variant="destructive" onClick={() => void remove(artist.id)} disabled={busy}>
            <Trash2 data-icon="inline-start" />
            Delete
          </Button>
        ) : (
          <span />
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={busy || !form.name.trim()}>
            {artist ? "Save artist" : "Create artist"}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}
