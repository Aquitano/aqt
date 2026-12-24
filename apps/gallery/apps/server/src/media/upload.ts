import { db } from "@aqt/gallery-db";
import { artwork, mediaAsset } from "@aqt/gallery-db/schema/gallery";
import sharp from "sharp";

import { filenameTitle } from "../api/routers/gallery-helpers";
import { fetchImage } from "./ssrf-fetch";
import type { MediaStore } from "./store";

const MAX_FILES = 25;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Decoded-pixel ceiling: a tiny highly-compressed file can still decode to
 * billions of pixels (a decompression bomb). 100MP clears legit art scans. */
const MAX_INPUT_PIXELS = 100_000_000;
/** Ingest is CPU- and network-bound per item, so a whole batch in flight would
 * either pin every decoded image in memory or burst a remote host. */
const INGEST_CONCURRENCY = 2;

/** sharp's detected format is the source of truth for what we store, never the
 * client-declared mime or extension, which can lie about the bytes. */
const FORMATS: Record<string, { mimeType: string; extension: string }> = {
  jpeg: { mimeType: "image/jpeg", extension: "jpg" },
  png: { mimeType: "image/png", extension: "png" },
  webp: { mimeType: "image/webp", extension: "webp" },
  gif: { mimeType: "image/gif", extension: "gif" },
};

type Failed = {
  readonly ok: false;
  readonly status: 400 | 413 | 415 | 500 | 502;
  readonly error: string;
};

function failed(status: Failed["status"], error: string): Failed {
  return { ok: false, status, error };
}

function tooLarge(filename: string) {
  return failed(413, `${filename} exceeds the ${MAX_FILE_BYTES / 1024 / 1024}MB limit`);
}

/** Run `work` over the items at most `limit` at a time, preserving order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const queue = items.map((item, index) => ({ item, index }));
  const results = Array.from<R>({ length: items.length });
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      results[next.index] = await work(next.item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

type ImageInput = {
  bytes: Buffer;
  declaredType: string;
  filename: string;
  title?: string;
  /** Provenance of a URL import; browser uploads have none. */
  sourceUrl?: string;
};

type Ingested = {
  ok: true;
  title: string;
  sourceUrl: string | null;
  asset: typeof mediaAsset.$inferInsert;
};

/** Validate an image, derive its thumbnail and store both. Uploads and URL
 * imports funnel through here, so they are stored exactly alike. */
async function ingestImage(
  store: MediaStore,
  userId: string,
  { bytes, declaredType, filename, title, sourceUrl }: ImageInput,
): Promise<Ingested | Failed> {
  const metadata = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS })
    .metadata()
    .catch(() => null);
  if (!metadata) return failed(400, `Could not process image: ${filename}`);
  const format = FORMATS[metadata.format];
  if (!format) return failed(415, `Unsupported file type: ${declaredType || filename}`);

  const thumbnail = await sharp(bytes, {
    animated: metadata.format === "gif",
    limitInputPixels: MAX_INPUT_PIXELS,
  })
    // webp strips the EXIF orientation, so bake it in or the thumbnail and the
    // browser-oriented original disagree.
    .rotate()
    .resize({ width: 900, height: 1200, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer()
    .catch(() => null);
  if (!thumbnail) return failed(400, `Could not process image: ${filename}`);

  const id = crypto.randomUUID();
  const asset = {
    id,
    userId,
    artworkId: crypto.randomUUID(),
    originalFilename: filename,
    mimeType: format.mimeType,
    byteSize: bytes.byteLength,
    // The visual size: EXIF orientations 5-8 swap width and height, and the 3D
    // frame takes its aspect from these.
    width: metadata.autoOrient.width,
    height: metadata.autoOrient.height,
    storagePath: `originals/${userId}/${id}.${format.extension}`,
    thumbnailPath: `thumbs/${userId}/${id}.webp`,
  };
  try {
    await store.put(asset.storagePath, bytes, asset.mimeType);
    await store.put(asset.thumbnailPath, thumbnail, "image/webp");
  } catch (error) {
    console.error(`Failed to store ${filename}`, error);
    await deleteStored(store, [asset]);
    return failed(500, "Upload failed");
  }
  return {
    ok: true,
    title: title?.trim() || filenameTitle(filename) || "Untitled artwork",
    sourceUrl: sourceUrl ?? null,
    asset,
  };
}

/** Best-effort: the caller is already returning an error, and a failed cleanup
 * must not mask it. */
async function deleteStored(
  store: MediaStore,
  assets: { storagePath: string; thumbnailPath: string }[],
) {
  await Promise.allSettled(
    assets.flatMap((asset) => [store.delete(asset.storagePath), store.delete(asset.thumbnailPath)]),
  );
}

/** Store a batch and record one unpublished artwork per image. All or nothing:
 * one bad image removes what the others stored. */
async function ingestBatch<T>(
  { store, userId }: { store: MediaStore; userId: string },
  items: readonly T[],
  load: (item: T) => Promise<({ ok: true } & ImageInput) | Failed>,
) {
  if (items.length === 0) return failed(400, "No files supplied");
  if (items.length > MAX_FILES) return failed(400, `Upload at most ${MAX_FILES} files at a time`);

  const results = await mapWithConcurrency(items, INGEST_CONCURRENCY, async (item) => {
    const image = await load(item);
    return image.ok ? ingestImage(store, userId, image) : image;
  });
  const ingested = results.filter((result) => result.ok);
  const assets = ingested.map((image) => image.asset);
  const failure = results.find((result) => !result.ok);
  if (failure) {
    await deleteStored(store, assets);
    return failure;
  }

  try {
    const rows = await db.transaction(async (tx) => {
      await tx.insert(artwork).values(
        ingested.map(({ title, sourceUrl, asset }) => ({
          id: asset.artworkId,
          userId,
          title,
          sourceUrl,
          primaryAssetId: asset.id,
        })),
      );
      return tx.insert(mediaAsset).values(assets).returning();
    });
    const titles = new Map(ingested.map(({ asset, title }) => [asset.artworkId, title]));
    const uploaded = rows.map((asset) => ({
      artworkId: asset.artworkId,
      asset,
      title: titles.get(asset.artworkId) ?? "",
    }));
    return { ok: true as const, uploaded };
  } catch (error) {
    console.error("Failed to record uploaded artworks", error);
    await deleteStored(store, assets);
    return failed(500, "Upload failed");
  }
}

export function uploadMedia({
  formData,
  ...target
}: {
  formData: FormData;
  store: MediaStore;
  userId: string;
}) {
  // Pair files with their titles before dropping empty ones, so a dropped file
  // can't shift the rest out of alignment.
  const titles = formData.getAll("titles");
  const files = formData.getAll("files").flatMap((file, index) => {
    const title = titles[index];
    return file instanceof File && file.size > 0
      ? [{ file, title: typeof title === "string" ? title : undefined }]
      : [];
  });
  return ingestBatch(target, files, async ({ file, title }) => {
    if (file.size > MAX_FILE_BYTES) return tooLarge(file.name);
    const bytes = await file.arrayBuffer().catch(() => null);
    if (!bytes) return failed(400, `Could not process image: ${file.name}`);
    return {
      ok: true,
      bytes: Buffer.from(bytes),
      declaredType: file.type,
      filename: file.name,
      title,
    };
  });
}

function filenameFromUrl(url: string) {
  const last = new URL(url).pathname.split("/").findLast(Boolean) ?? "imported-image";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

/** Each URL is downloaded once and stored as an upload would be, so the gallery
 * never depends on a live third-party URL afterwards. */
export function importMediaFromUrls({
  items,
  ...target
}: {
  items: readonly { url: string; title?: string }[];
  store: MediaStore;
  userId: string;
}) {
  return ingestBatch(target, items, async ({ url, title }) => {
    const filename = filenameFromUrl(url);
    const image = await fetchImage(url, MAX_FILE_BYTES);
    if (image.ok) {
      return {
        ok: true,
        bytes: image.bytes,
        declaredType: image.contentType,
        filename,
        title,
        sourceUrl: url,
      };
    }
    if (image.reason === "too-large") return tooLarge(filename);
    return failed(502, `Could not download image${image.status ? ` (HTTP ${image.status})` : ""}`);
  });
}
