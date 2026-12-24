import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import path from "node:path";

import sharp from "sharp";

import {
  imageMetadata,
  noRows,
  remoteArtwork,
  solidPng,
  stubFetch,
  stubImageFetch,
  useTempStore,
} from "../testing/images";
import { deleteArtworkCacheFiles } from "./delete-files";
import { servePublicImage, warmArtworkImages } from "./public-image";
import type { ImageRows } from "./rows";

type AssetRow = NonNullable<Awaited<ReturnType<ImageRows["mediaAsset"]>>>;

const temp = useTempStore();
let rows: ImageRows = noRows;
beforeEach(() => {
  rows = noRows;
});
afterEach(() => mock.restore());

function artworkRows(row: ReturnType<typeof remoteArtwork>, asset?: AssetRow): ImageRows {
  return { ...noRows, artwork: async () => row, mediaAsset: async () => asset };
}

function baseOpts() {
  return {
    store: temp.store,
    rows,
    entity: "artwork" as const,
    id: "art-1",
    variant: "full" as const,
  };
}

describe("remote image resizing", () => {
  test("serves and caches each remote variant at its own size", async () => {
    rows = artworkRows(remoteArtwork());
    const calls = await stubImageFetch(3000, 2000);
    const variants = [
      ["full", 2048],
      ["mid", 1024],
      ["thumb", 480],
    ] as const;

    const checkVariant = async ([variant, width]: (typeof variants)[number]) => {
      const res = await servePublicImage({ ...baseOpts(), variant });
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/webp");
      expect(await imageMetadata(res)).toMatchObject({ format: "webp", width });
    };
    await Promise.all(variants.map(checkVariant));
    const fetched = calls.mock.calls.length;
    await Promise.all(variants.map(checkVariant));
    expect(calls).toHaveBeenCalledTimes(fetched);
  });

  test("warmArtworkImages derives mid and full so the first visit is a cache hit", async () => {
    rows = artworkRows(remoteArtwork());
    const calls = await stubImageFetch(3000, 2000);

    await warmArtworkImages({
      store: temp.store,
      rows,
      ownerId: "owner-1",
      artworkIds: ["art-1"],
    });
    const fetchedDuringWarm = calls.mock.calls.length;
    expect(fetchedDuringWarm).toBeGreaterThan(0);

    const mid = await servePublicImage({ ...baseOpts(), variant: "mid" });
    const full = await servePublicImage(baseOpts());

    expect(mid.status).toBe(200);
    expect(full.status).toBe(200);
    expect(calls).toHaveBeenCalledTimes(fetchedDuringWarm);
    const meta = await imageMetadata(mid);
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBe(1024);
  });

  test("re-encodes a small source to webp without enlarging it", async () => {
    rows = artworkRows(remoteArtwork());
    await stubImageFetch(512, 512);

    const res = await servePublicImage(baseOpts());

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    const meta = await imageMetadata(res);
    expect(meta.width).toBe(512);
    expect(meta.height).toBe(512);
  });

  test("second request serves the cached webp and revalidates to 304", async () => {
    rows = artworkRows(remoteArtwork());
    const calls = await stubImageFetch(3000, 2000);

    const first = await servePublicImage(baseOpts());
    expect(first.status).toBe(200);
    expect(calls).toHaveBeenCalledTimes(1);
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const second = await servePublicImage(baseOpts());
    expect(second.status).toBe(200);
    expect(second.headers.get("Content-Type")).toBe("image/webp");
    // The disk cache answered — upstream was not hit a second time.
    expect(calls).toHaveBeenCalledTimes(1);

    const revalidated = await servePublicImage({
      ...baseOpts(),
      ifNoneMatch: etag ?? undefined,
    });
    expect(revalidated.status).toBe(304);
    expect(calls).toHaveBeenCalledTimes(1);
  });
});

describe("servePublicImage — upstream negative cache", () => {
  test("a failed upstream is not re-fetched on the next cold request", async () => {
    // Unique URL: the negative cache is module-level state shared across
    // tests, so poisoning the shared one here would break the success-path tests.
    const badUrl = "https://203.0.113.9/broken.png";
    rows = artworkRows(remoteArtwork({ imageUrl: badUrl }));
    // A 200 with an HTML body is rejected without retries (unknown type).
    const calls = stubFetch(Buffer.from("<html>nope</html>"), {
      headers: { "Content-Type": "text/html" },
    });

    const first = await servePublicImage(baseOpts());
    expect(first.status).toBe(502);
    expect(calls).toHaveBeenCalledTimes(1);

    const second = await servePublicImage(baseOpts());
    expect(second.status).toBe(502);
    // Negative-cached — the upstream host was not contacted again.
    expect(calls).toHaveBeenCalledTimes(1);
  });
});

describe("servePublicImage — local upload resize cap", () => {
  test("caps the full-res original to webp, leaving the stored file untouched", async () => {
    const storagePath = path.join(temp.root, "originals", "art-1.png");
    const original = await solidPng(3000, 2000);
    await Bun.write(storagePath, original, { createPath: true });

    rows = artworkRows(remoteArtwork({ imageUrl: null, primaryAssetId: "asset-1" }), {
      storagePath,
      thumbnailPath: path.join(temp.root, "thumbs", "art-1.webp"),
      mimeType: "image/png",
    });

    const res = await servePublicImage(baseOpts());

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    const meta = await imageMetadata(res);
    expect(meta.format).toBe("webp");
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(2048);
    // The archival original is never rewritten.
    const stored = await sharp(storagePath).metadata();
    expect(stored.format).toBe("png");
    expect(stored.width).toBe(3000);
  });
});

describe("deleteArtworkCacheFiles — primary-asset swap invalidation", () => {
  test("purges the capped cache so the next request re-derives the new asset", async () => {
    const storagePath = path.join(temp.root, "originals", "art-1.png");
    await Bun.write(storagePath, await solidPng(600, 400), {
      createPath: true,
    });
    rows = artworkRows(remoteArtwork({ imageUrl: null, primaryAssetId: "asset-1" }), {
      storagePath,
      thumbnailPath: path.join(temp.root, "thumbs", "art-1.webp"),
      mimeType: "image/png",
    });

    await servePublicImage(baseOpts());
    const cappedFile = path.join(temp.root, "public-image-cache", "artwork-art-1-full-v2.webp");
    expect(await Bun.file(cappedFile).exists()).toBe(true);

    await deleteArtworkCacheFiles({ store: temp.store, artworkId: "art-1" });

    expect(await Bun.file(cappedFile).exists()).toBe(false);
  });
});

describe("servePublicImage — unpublished owner-preview access control", () => {
  test("404s for a non-owner viewing an unpublished artwork", async () => {
    rows = artworkRows(remoteArtwork({ isPublished: false }));
    const calls = await stubImageFetch(512, 512);

    const res = await servePublicImage({
      ...baseOpts(),
      resolveViewer: async () => "someone-else",
    });

    expect(res.status).toBe(404);
    // Access denied before any upstream fetch.
    expect(calls).toHaveBeenCalledTimes(0);
  });

  test("serves the owner their own unpublished artwork, privately cached", async () => {
    rows = artworkRows(remoteArtwork({ isPublished: false }));
    await stubImageFetch(512, 512);

    const res = await servePublicImage({
      ...baseOpts(),
      resolveViewer: async () => "owner-1",
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=0, must-revalidate");
  });
});
