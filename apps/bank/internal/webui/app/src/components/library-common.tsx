import { Alert, AlertDescription, AlertTitle } from "@aqt/ui/components/alert";
import { Badge } from "@aqt/ui/components/badge";
import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FileUp, ShieldAlert } from "lucide-react";
import { useRef, useState } from "react";

import { FormField } from "@/components/form";
import { uploadFiles, type RecordedDate } from "@/lib/library-api";

export const ITEM_KINDS = [
  "movie",
  "series",
  "episode",
  "video",
  "track",
  "album",
  "podcast",
  "book",
  "article",
  "other",
];
export const COLLECTION_KINDS = ["playlist", "watchlist", "library", "list"];
export const STATUSES = [
  { value: "unset", label: "Not recorded" },
  { value: "planned", label: "Planned" },
  { value: "in_progress", label: "In progress" },
  { value: "seen", label: "Seen" },
  { value: "paused", label: "Paused" },
  { value: "completed", label: "Completed" },
  { value: "dropped", label: "Dropped" },
];
export const statusLabel = (status: string) =>
  STATUSES.find((option) => option.value === status)?.label ?? status;
export function recordedDate(date: RecordedDate) {
  if (!date.value || date.precision === "unknown") return "Date unknown";
  if (date.precision === "day") return `${date.value} · time unknown`;
  const value = new Date(date.value);
  return Number.isNaN(value.getTime()) ? "Date unknown" : value.toLocaleString();
}
export function SourceLabel({ source, account }: { source: string; account?: string }) {
  return (
    <span className="text-xs text-muted-foreground">
      {source || "Source unknown"}
      {account ? ` · ${account}` : ""}
    </span>
  );
}
export function ErrorNotice({ error }: { error: Error }) {
  return (
    <Alert variant="destructive">
      <ShieldAlert />
      <AlertTitle>Could not complete the request</AlertTitle>
      <AlertDescription>{error.message}</AlertDescription>
    </Alert>
  );
}
export function UploadFiles({ itemId }: { itemId?: string }) {
  const client = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const upload = useMutation({
    mutationFn: () => uploadFiles(files, itemId),
    onSuccess: async () => {
      setFiles([]);
      if (input.current) input.current.value = "";
      await client.invalidateQueries({ queryKey: ["library"] });
      await client.invalidateQueries({ queryKey: ["find"] });
    },
  });
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        upload.mutate();
      }}
    >
      <FormField label="Add files">
        {(id) => (
          <Input
            ref={input}
            id={id}
            type="file"
            multiple
            onChange={(event) => {
              upload.reset();
              setFiles(Array.from(event.target.files ?? []));
            }}
          />
        )}
      </FormField>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={!files.length || upload.isPending} variant="outline">
          <FileUp data-icon="inline-start" />
          {upload.isPending
            ? "Uploading…"
            : `Upload${files.length ? ` ${files.length} files` : ""}`}
        </Button>
        {upload.isSuccess && (
          <Badge variant="secondary" role="status">
            {upload.data.length} files saved
          </Badge>
        )}
      </div>
      {upload.isError && <ErrorNotice error={upload.error} />}
    </form>
  );
}
export function safeExternalURL(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}
