import { env } from "@aqt/gallery-env/web";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { useTRPC } from "@/utils/trpc";

import { type ImportItem, parseUrls, runImport, stage } from "./import-queue";

async function uploadFiles(items: ImportItem[], signal: AbortSignal) {
  const body = new FormData();
  for (const item of items) {
    body.append("files", item.source);
    body.append("titles", item.title);
  }
  const response = await fetch(`${env.VITE_SERVER_URL}/media/upload`, {
    method: "POST",
    body,
    credentials: "include",
    signal,
  });
  const data = (await response.json().catch(() => null)) as {
    uploaded?: { artworkId: string }[];
    error?: string;
  } | null;
  if (!response.ok) throw new Error(data?.error ?? "Upload failed");
  return (data?.uploaded ?? []).map((upload) => upload.artworkId);
}

function revokePreviews(items: ImportItem[]) {
  for (const item of items) {
    if (item.source instanceof File) URL.revokeObjectURL(item.previewUrl);
  }
}

/** The staging queue of the import dialog, for files and remote URLs alike. */
export function useImportQueue() {
  const trpc = useTRPC();
  const importFromUrl = useMutation(trpc.artworks.importFromUrl.mutationOptions());
  const [items, setItems] = useState<ImportItem[]>([]);
  // The queue as of the last change, for handlers that change it twice before
  // the next render and for the running import.
  const latest = useRef(items);
  const run = useRef<AbortController | null>(null);
  const [isImporting, setIsImporting] = useState(false);

  useEffect(() => () => revokePreviews(latest.current), []);

  const setQueue = (next: ImportItem[]) => {
    latest.current = next;
    setItems(next);
  };
  const update = (id: string, patch: Partial<ImportItem>) =>
    setQueue(latest.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  /** Queues new sources and returns how many there were. */
  const add = (sources: (File | string)[]) => {
    const added = stage(latest.current, sources);
    setQueue([...latest.current, ...added]);
    return added.length;
  };

  const send = async (group: ImportItem[], signal: AbortSignal) => {
    const [first] = group;
    if (typeof first?.source !== "string") return uploadFiles(group, signal);
    const { imported } = await importFromUrl.mutateAsync({
      items: [{ url: first.source, title: first.title || undefined }],
    });
    return imported.map((artwork) => artwork.artworkId);
  };

  return {
    items,
    isImporting,
    addFiles: (files: Iterable<File>) =>
      add([...files].filter((file) => file.type.startsWith("image/") && file.size > 0)),
    addUrlText: (text: string) => add(parseUrls(text)),
    updateTitle: (id: string, title: string) => update(id, { title }),
    remove: (id: string) => {
      revokePreviews(latest.current.filter((item) => item.id === id));
      setQueue(latest.current.filter((item) => item.id !== id));
    },
    clear: () => {
      revokePreviews(latest.current);
      setQueue([]);
    },
    cancel: () => run.current?.abort(),
    importAll: async () => {
      const { signal } = (run.current = new AbortController());
      setIsImporting(true);
      const pending = latest.current.filter((item) => item.status !== "done");
      for (const item of pending) update(item.id, { status: "ready", error: undefined });
      const result = await runImport({
        items: pending,
        send: (group) => send(group, signal),
        update,
        signal,
      });
      setIsImporting(false);
      return { ...result, cancelled: signal.aborted };
    },
  };
}
