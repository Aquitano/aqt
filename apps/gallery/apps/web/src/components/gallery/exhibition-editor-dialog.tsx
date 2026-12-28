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
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import { useTRPC } from "@/utils/trpc";

import { FormField } from "./form-field";

/** Creates an exhibition and opens it in the studio. */
export function ExhibitionEditorDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const create = useMutation(trpc.exhibitions.create.mutationOptions());
  const [form, setForm] = useState({ name: "", tagline: "", description: "" });
  const name = form.name.trim();

  const submit = async () => {
    if (!name) return;
    const created = await create.mutateAsync({
      name,
      tagline: form.tagline.trim() || null,
      description: form.description.trim() || null,
    });
    await queryClient.invalidateQueries(trpc.exhibitions.pathFilter());
    toast.success("Exhibition created");
    await navigate({ to: "/exhibitions/$exhibitionId", params: { exhibitionId: created.id } });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Create an exhibition</DialogTitle>
          <DialogDescription>
            Starts with one room you can fill with artworks and walk through in 3D. Add more rooms
            any time.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <FormField id="exhibition-name" label="Name">
            <Input
              id="exhibition-name"
              autoFocus
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === "Enter") void submit();
              }}
            />
          </FormField>
          <FormField id="exhibition-tagline" label="Tagline">
            <Input
              id="exhibition-tagline"
              placeholder="Shown beneath the title"
              value={form.tagline}
              onChange={(event) => setForm({ ...form, tagline: event.target.value })}
            />
          </FormField>
          <FormField id="exhibition-description" label="Description">
            <Textarea
              id="exhibition-description"
              className="max-h-48"
              value={form.description}
              onChange={(event) => setForm({ ...form, description: event.target.value })}
            />
          </FormField>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={create.isPending}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={create.isPending || !name}>
            Create exhibition
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
