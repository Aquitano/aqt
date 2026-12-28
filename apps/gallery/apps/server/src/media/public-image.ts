import sharp from "sharp";

import { mediaKey } from "./paths";
import type { ImageRows } from "./rows";
import { fetchImage } from "./ssrf-fetch";
import type { MediaStore } from "./store";

/** The upload/import ceiling, on the anonymous serve path too. */
const MAX_UPSTREAM_BYTES = 25 * 1024 * 1024;

/**
 * Serves exhibition imagery to the browser from our own backend.
 *
 * The database stores *source* URLs (e.g. Wikimedia Commons open-access
 * files). On first request the server downloads the image into the media
 * store; afterwards it streams straight from there. The browser only ever
 * talks to this API — no third-party hotlinking, and WebGL texture CORS
 * is handled by our own CORS middleware.
 *
 * Published artworks without an external source URL (user uploads) are
 * served straight from their stored primary media asset instead.
 */

const ENTITIES = ["artwork", "exhibition"] as const;
type Entity = (typeof ENTITIES)[number];

const VARIANTS = ["full", "mid", "thumb", "cover"] as const;
type Variant = (typeof VARIANTS)[number];

const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** Where an image comes from: a remote source URL (proxied + cached) or an
 * object already in the store (user-uploaded media asset). `isPublic` is false
 * only for an owner previewing their own unpublished work, which must never
 * land in a shared/CDN cache. */
type ImageSource = { isPublic: boolean } & (
  | { kind: "remote"; url: string }
  | { kind: "local"; key: string; contentType: string }
);

async function findSource(
  rows: ImageRows,
  entity: Entity,
  id: string,
  variant: Variant,
  resolveViewer?: () => Promise<string | undefined>,
): Promise<ImageSource | null> {
  // The session lookup is lazy so published images never pay for it.
  const mayView = async (isPublished: boolean, ownerId: string | null) =>
    isPublished || (ownerId !== null && ownerId === (await resolveViewer?.()));

  if (entity === "exhibition") {
    const row = await rows.exhibitionCover(id);
    if (!row?.coverImageUrl || !(await mayView(row.isPublished, row.createdBy))) return null;
    return { kind: "remote", url: row.coverImageUrl, isPublic: row.isPublished };
  }

  const row = await rows.artwork(id);
  if (!row || !(await mayView(row.isPublished, row.userId))) return null;
  const isPublic = row.isPublished;
  const url = (variant === "thumb" ? row.thumbnailUrl : null) ?? row.imageUrl;
  if (url) return { kind: "remote", url, isPublic };
  const asset = row.primaryAssetId ? await rows.mediaAsset(row.primaryAssetId) : null;
  if (!asset) return null;
  return variant === "thumb"
    ? { kind: "local", key: mediaKey(asset.thumbnailPath), contentType: "image/webp", isPublic }
    : { kind: "local", key: mediaKey(asset.storagePath), contentType: asset.mimeType, isPublic };
}

/** Published imagery is content-stable per (entity, id, variant) and served
 * from our cache, so it gets a year-long immutable cache plus an ETag for CDN
 * revalidation. An owner's unpublished preview stays private and revalidates. */
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const PRIVATE_CACHE_CONTROL = "private, max-age=0, must-revalidate";

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  // RFC 7232: `*` matches any current representation.
  if (ifNoneMatch.trim() === "*") return true;
  return ifNoneMatch.split(",").some((tag) => tag.trim() === etag || tag.trim() === `W/${etag}`);
}

/** Serve a stored image with validators, or null if the object is absent.
 * Answers 304 when the client's `If-None-Match` already holds the current
 * bytes, so a revalidating CDN/browser skips the body. */
export async function serveStoredImage(options: {
  store: MediaStore;
  key: string;
  contentType: string;
  cacheControl: string;
  ifNoneMatch?: string;
}): Promise<Response | null> {
  const object = await options.store.get(options.key);
  if (!object) return null;
  const headers = {
    "Content-Type": options.contentType,
    "Cache-Control": options.cacheControl,
    "X-Content-Type-Options": "nosniff",
    ETag: object.etag,
  };
  if (etagMatches(options.ifNoneMatch, object.etag)) {
    // The body is never read on a 304; releasing it keeps the backend from
    // holding an open file handle / socket for the rest of the process.
    await object.stream.cancel();
    return new Response(null, { status: 304, headers });
  }
  return new Response(object.stream, {
    headers: { ...headers, "Content-Length": String(object.size) },
  });
}

/** The image an exhibition shows as its cover: a chosen member artwork, then a
 * stored remote cover (seeded content), then the first hung artwork. */
export function coverImage(
  e: { id: string; coverArtworkId: string | null; coverImageUrl: string | null },
  firstArtworkId: string | undefined,
): { entity: Entity; id: string; variant: Variant } | null {
  if (e.coverArtworkId) return { entity: "artwork", id: e.coverArtworkId, variant: "thumb" };
  if (e.coverImageUrl) return { entity: "exhibition", id: e.id, variant: "cover" };
  if (firstArtworkId) return { entity: "artwork", id: firstArtworkId, variant: "thumb" };
  return null;
}

export function isEntity(value: string): value is Entity {
  return (ENTITIES as readonly string[]).includes(value);
}

export function isVariant(value: string): value is Variant {
  return (VARIANTS as readonly string[]).includes(value);
}

/** Bumped whenever the cached encoding changes so stale files are re-derived
 * instead of served. v2 caps imagery to <=2048px webp so a single WebGL texture
 * upload stays bounded. */
const CACHE_VERSION = "-v2";
/** v1 had no suffix. Nothing serves its files, but a delete still removes them. */
const LEGACY_VERSION = "";

/** The cache key for one entity image, sans extension. The id is sanitised so a
 * crafted id can never escape the cache prefix. */
function cacheBaseFor(
  entity: Entity,
  id: string,
  variant: Variant,
  version = CACHE_VERSION,
): string {
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `public-image-cache/${entity}-${safeId}-${variant}${version}`;
}

/** Every cache key that could exist for an entity's image. Used to purge the
 * cache when the entity is deleted. */
export function publicImageCacheTargets(entity: Entity, id: string): string[] {
  return VARIANTS.flatMap((variant) =>
    [CACHE_VERSION, LEGACY_VERSION].flatMap((version) =>
      Object.values(EXT_BY_TYPE).map(
        (ext) => `${cacheBaseFor(entity, id, variant, version)}.${ext}`,
      ),
    ),
  );
}

type UpstreamImage = { bytes: Buffer; contentType: string };

const MAX_UPSTREAM_CONCURRENCY = 2;
let activeUpstream = 0;
const upstreamWaiters: Array<() => void> = [];
const inflightByUrl = new Map<string, Promise<UpstreamImage | null>>();

/** Failed upstream fetches are negative-cached briefly: a dead source is never
 * written to the cache, so every cold request would otherwise burn the retry
 * ladder and stall other paintings' cache misses behind it. */
const NEGATIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const failedUntilByUrl = new Map<string, number>();

function noteUpstreamFailure(url: string) {
  const now = Date.now();
  for (const [key, expiry] of failedUntilByUrl) {
    if (expiry <= now) failedUntilByUrl.delete(key);
  }
  failedUntilByUrl.set(url, now + NEGATIVE_CACHE_TTL_MS);
}

/** Image hosts (e.g. Wikimedia) rate-limit hard bursts, but a fully serial
 * queue stalls a cold room load past the HTTP timeout. */
async function withUpstreamSlot<T>(work: () => Promise<T>): Promise<T> {
  // A woken waiter inherits the releaser's slot instead of re-counting, so the
  // count can't transiently dip and admit an extra fetch.
  if (activeUpstream >= MAX_UPSTREAM_CONCURRENCY) {
    await new Promise<void>((resolve) => upstreamWaiters.push(resolve));
  } else {
    activeUpstream++;
  }
  try {
    return await work();
  } finally {
    const next = upstreamWaiters.shift();
    if (next) next();
    else activeUpstream--;
  }
}

async function downloadUpstream(url: string): Promise<UpstreamImage | null> {
  const image = await fetchImage(url, MAX_UPSTREAM_BYTES, withUpstreamSlot);
  // A 200 with an HTML error page or an empty body would otherwise be cached as
  // immutable and served forever with no self-heal path.
  if (image.ok && EXT_BY_TYPE[image.contentType] && image.bytes.byteLength > 0) return image;
  noteUpstreamFailure(url);
  return null;
}

/** Deduped per source URL. */
function fetchUpstream(url: string): Promise<UpstreamImage | null> {
  if ((failedUntilByUrl.get(url) ?? 0) > Date.now()) return Promise.resolve(null);
  const task =
    inflightByUrl.get(url) ?? downloadUpstream(url).finally(() => inflightByUrl.delete(url));
  inflightByUrl.set(url, task);
  return task;
}

/** The largest dimension we serve per variant. Above 2048px a single GPU
 * texture upload becomes a multi-hundred-ms stall, so cap at the cache boundary
 * rather than shipping originals. `mid` is the renderer's streaming tier
 * between the thumbnail and the full-res canvas. A local `thumb` streams its
 * stored thumbnail untouched; a remote one has no stored file and would
 * otherwise re-encode the full-size source, so it is capped small. */
const MAX_DIMENSION_BY_VARIANT = {
  full: 2048,
  cover: 2048,
  mid: 1024,
  thumb: 480,
} satisfies Record<Variant, number>;
const WEBP_QUALITY = 82;

/** Downscale oversized imagery to a <=maxDimension webp for caching. `.rotate()`
 * bakes EXIF orientation in before sharp strips metadata, so re-encoded photos
 * aren't left sideways. Returns null when sharp can't decode the input, so
 * callers fall back to the untouched original (serving something beats a 500). */
async function encodeCapped(input: Buffer, maxDimension: number): Promise<Buffer | null> {
  try {
    return await sharp(input)
      .rotate()
      .resize({
        width: maxDimension,
        height: maxDimension,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer();
  } catch {
    return null;
  }
}

type StoredImage = { key: string; contentType: string };
type UpstreamBudget = () => { ok: boolean; retryAfterMs: number };

type ImageRequest = {
  store: MediaStore;
  rows: ImageRows;
  entity: Entity;
  id: string;
  variant: Variant;
};

async function readStored(store: MediaStore, key: string): Promise<Buffer | null> {
  const object = await store.get(key);
  if (!object) return null;
  return Buffer.from(await new Response(object.stream).arrayBuffer());
}

/** The capped webp of a stored original, derived on first use. Thumbnails (already
 * a small webp), animated GIFs and anything sharp can't decode are served as they
 * are. The original is the archival copy and never touched. */
async function ensureLocal(
  { store, entity, id, variant }: ImageRequest,
  source: StoredImage,
): Promise<StoredImage> {
  if (variant === "thumb" || source.contentType === "image/gif") return source;
  // full and cover cap the same original to the same size.
  const key = `${cacheBaseFor(entity, id, variant === "cover" ? "full" : variant)}.webp`;
  const cached = { key, contentType: "image/webp" };
  if (await store.head(key)) return cached;
  const original = await readStored(store, source.key);
  const capped = original && (await encodeCapped(original, MAX_DIMENSION_BY_VARIANT[variant]));
  if (!capped) return source;
  await store.put(key, capped, cached.contentType);
  return cached;
}

/** The capped copy of a remote source, fetched on first use; the extension
 * records the content type. Animated GIFs and anything sharp can't decode are
 * cached verbatim. A response means it could not be fetched. */
async function ensureRemote(
  { store, entity, id, variant }: ImageRequest,
  url: string,
  checkBudget?: UpstreamBudget,
): Promise<StoredImage | Response> {
  const cacheBase = cacheBaseFor(entity, id, variant);
  for (const [contentType, ext] of Object.entries(EXT_BY_TYPE)) {
    const key = `${cacheBase}.${ext}`;
    if (await store.head(key)) return { key, contentType };
  }
  const budget = checkBudget?.();
  if (budget && !budget.ok) {
    return new Response("Too many image requests", {
      status: 429,
      headers: { "Retry-After": String(Math.ceil(budget.retryAfterMs / 1000)) },
    });
  }
  const upstream = await fetchUpstream(url);
  if (!upstream) return new Response("Upstream image unavailable", { status: 502 });
  const capped =
    upstream.contentType === "image/gif"
      ? null
      : await encodeCapped(upstream.bytes, MAX_DIMENSION_BY_VARIANT[variant]);
  const contentType = capped ? "image/webp" : upstream.contentType;
  const key = `${cacheBase}.${EXT_BY_TYPE[contentType]}`;
  await store.put(key, capped ?? upstream.bytes, contentType);
  return { key, contentType };
}

/** Derive an artwork's streaming variants ahead of its first visitor, so a
 * cold exhibition load never pays a resize (or an upstream fetch) per painting.
 * Best-effort: failures are logged and the next request re-derives. One after
 * another, so a batch import doesn't fan out into dozens of encodes. */
export async function warmArtworkImages(opts: {
  store: MediaStore;
  rows: ImageRows;
  ownerId: string;
  artworkIds: readonly string[];
}): Promise<void> {
  for (const id of opts.artworkIds) {
    for (const variant of ["mid", "full"] as const) {
      const request = { ...opts, entity: "artwork", id, variant } as const;
      try {
        const source = await findSource(
          opts.rows,
          "artwork",
          id,
          variant,
          async () => opts.ownerId,
        );
        if (source?.kind === "local") await ensureLocal(request, source);
        else if (source) await ensureRemote(request, source.url);
      } catch (error) {
        console.warn(`image warm-up failed for ${id}/${variant}`, error);
      }
    }
  }
}

export async function servePublicImage(
  options: ImageRequest & {
    /** The request's `If-None-Match`, for conditional 304 responses. */
    ifNoneMatch?: string;
    resolveViewer?: () => Promise<string | undefined>;
    /** Consulted only when the request would fetch from a third party, so cache
     * hits and local files are never rate-limited. */
    checkUpstreamBudget?: UpstreamBudget;
  },
): Promise<Response> {
  const { store, rows, entity, id, variant } = options;
  // The source carries the publish/owner check, so an unpublished artwork is
  // never served, not even from the cache.
  const source = await findSource(rows, entity, id, variant, options.resolveViewer);
  if (!source) return new Response("Not found", { status: 404 });
  const image =
    source.kind === "local"
      ? await ensureLocal(options, source)
      : await ensureRemote(options, source.url, options.checkUpstreamBudget);
  if (image instanceof Response) return image;
  const response = await serveStoredImage({
    store,
    key: image.key,
    contentType: image.contentType,
    cacheControl: source.isPublic ? IMMUTABLE_CACHE_CONTROL : PRIVATE_CACHE_CONTROL,
    ifNoneMatch: options.ifNoneMatch,
  });
  return response ?? new Response("Not found", { status: 404 });
}
