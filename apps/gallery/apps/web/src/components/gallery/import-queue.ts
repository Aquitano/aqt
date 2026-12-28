/** The server accepts at most this many files per upload. */
const MAX_PER_REQUEST = 25;
/** How many remote-URL downloads to run at once. */
const URL_CONCURRENCY = 3;
/** Cap on staged items. Stops a paste of hundreds of URLs from queuing a run
 * that mostly fails against the server's per-user import rate limit. */
export const MAX_QUEUE = 100;

export type ImportItem = {
  id: string;
  /** A local file, or the URL of a remote image. */
  source: File | string;
  title: string;
  previewUrl: string;
  status: "ready" | "uploading" | "done" | "error";
  error?: string;
};

function titleFromFilename(name: string) {
  return (
    name
      .replace(/\.[a-z0-9]+$/i, "")
      .replace(/[_-]+/g, " ")
      .trim() || "Untitled artwork"
  );
}

function titleFromUrl(url: string) {
  try {
    const last = new URL(url).pathname.split("/").findLast(Boolean);
    return last ? titleFromFilename(decodeURIComponent(last)) : "Imported image";
  } catch {
    return "Imported image";
  }
}

/** Pulls http(s) URLs out of pasted or typed text, one candidate per line. */
export function parseUrls(text: string) {
  return text
    .split(/[\n\r]+/)
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//i.test(line));
}

const sourceKey = (source: File | string) =>
  typeof source === "string" ? source : `${source.name}:${source.size}`;

/** The items for sources that aren't queued yet, up to the queue's cap. */
export function stage(queue: ImportItem[], sources: (File | string)[]): ImportItem[] {
  const seen = new Set(queue.map((item) => sourceKey(item.source)));
  const fresh = sources.filter((source) => {
    const key = sourceKey(source);
    return !seen.has(key) && seen.add(key);
  });
  return fresh.slice(0, MAX_QUEUE - queue.length).map((source) => ({
    id: crypto.randomUUID(),
    source,
    title: typeof source === "string" ? titleFromUrl(source) : titleFromFilename(source.name),
    previewUrl: typeof source === "string" ? source : URL.createObjectURL(source),
    status: "ready",
  }));
}

/**
 * Import every item, reporting each one's status through `update`. Files go up
 * in server-sized batches, URLs one by one. A batch that fails is retried file
 * by file, so one bad image can't sink the rest. Aborting starts nothing new
 * and leaves what hasn't finished ready for another run.
 */
export async function runImport({
  items,
  send,
  update,
  signal,
}: {
  items: ImportItem[];
  /** Imports the items and resolves to their artwork ids, in order. */
  send: (items: ImportItem[]) => Promise<string[]>;
  update: (id: string, patch: Pick<ImportItem, "status" | "error">) => void;
  signal: AbortSignal;
}) {
  const importedArtworkIds: string[] = [];
  let failed = 0;

  const importGroup = async (group: ImportItem[]) => {
    if (signal.aborted) return;
    const mark = (status: ImportItem["status"], error?: string) => {
      for (const item of group) update(item.id, { status, error });
    };
    mark("uploading");
    try {
      const artworkIds = await send(group);
      if (artworkIds.length !== group.length) throw new Error("No result returned");
      importedArtworkIds.push(...artworkIds);
      mark("done");
    } catch (error) {
      if (signal.aborted) {
        mark("ready");
      } else if (group.length > 1) {
        for (const item of group) await importGroup([item]);
      } else {
        failed += 1;
        mark("error", error instanceof Error ? error.message : "Import failed");
      }
    }
  };

  const files = items.filter((item) => item.source instanceof File);
  for (let start = 0; start < files.length; start += MAX_PER_REQUEST) {
    await importGroup(files.slice(start, start + MAX_PER_REQUEST));
  }
  const urls = items.filter((item) => typeof item.source === "string");
  const worker = async () => {
    for (let item = urls.shift(); item; item = urls.shift()) await importGroup([item]);
  };
  await Promise.all(Array.from({ length: URL_CONCURRENCY }, worker));

  return { importedArtworkIds, failed };
}
