import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import path from "node:path";

import {
  imageMetadata,
  noRows,
  remoteArtwork,
  stubFetch,
  stubImageFetch,
  useTempStore,
} from "../testing/images";
import { deleteExhibitionCacheFiles } from "./delete-files";
import { ogCardKey, serveOgCard } from "./og-card";
import type { MediaRows } from "./rows";

type ExhibitionRow = NonNullable<Awaited<ReturnType<MediaRows["exhibitionBySlug"]>>>;

const temp = useTempStore();
let rows = noRows;
beforeEach(() => {
  rows = noRows;
});
afterEach(() => mock.restore());

/** The cache key of a card, as a path under the temp disk root. */
function cardFile(root: string, id: string): string {
  return path.join(root, ogCardKey(id));
}

/** A published exhibition whose cover is a member artwork served from a remote
 * source URL. */
function publishedExhibitionRow(over: Partial<ExhibitionRow> = {}): ExhibitionRow {
  return {
    id: "exh-1",
    kind: "exhibition",
    name: "Impressionist Wing",
    tagline: "Light and colour",
    theme: { wallColor: "#2b2016" },
    coverImageUrl: null,
    coverArtworkId: "art-1",
    isPublished: true,
    ...over,
  };
}

/** Rows for a card render: the exhibition, one room, one placement (also the
 * cover artwork), and that artwork's source. */
function wireExhibition(exhibitionOver: Partial<ExhibitionRow> = {}) {
  rows = {
    ...noRows,
    exhibitionBySlug: async () => publishedExhibitionRow(exhibitionOver),
    roomIds: async () => ["room-1"],
    placedArtworkIds: async () => ["art-1"],
    artwork: async () => remoteArtwork(),
  };
}

describe("serveOgCard — compose and cache", () => {
  test("composes a 1200x630 png and caches it to disk", async () => {
    wireExhibition();
    await stubImageFetch(600, 400);

    const res = await serveOgCard({ store: temp.store, rows, slug: "wing" });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    const meta = await imageMetadata(res);
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(1200);
    expect(meta.height).toBe(630);

    expect(await Bun.file(cardFile(temp.root, "exh-1")).exists()).toBe(true);
  });

  test("second request serves the cached card and revalidates to 304", async () => {
    wireExhibition();
    const calls = await stubImageFetch(600, 400);

    const first = await serveOgCard({ store: temp.store, rows, slug: "wing" });
    expect(first.status).toBe(200);
    expect(calls).toHaveBeenCalledTimes(1);
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const second = await serveOgCard({ store: temp.store, rows, slug: "wing" });
    expect(second.status).toBe(200);
    expect(second.headers.get("Content-Type")).toBe("image/png");
    // The disk cache answered — the cover was not fetched again.
    expect(calls).toHaveBeenCalledTimes(1);

    const revalidated = await serveOgCard({
      store: temp.store,
      rows,
      slug: "wing",
      ifNoneMatch: etag ?? undefined,
    });
    expect(revalidated.status).toBe(304);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  test("renders without a cover when the entity has none", async () => {
    rows = {
      ...noRows,
      exhibitionBySlug: async () =>
        publishedExhibitionRow({ coverArtworkId: null, coverImageUrl: null }),
      roomIds: async () => ["room-1"],
    };
    const calls = await stubImageFetch(600, 400);

    const res = await serveOgCard({ store: temp.store, rows, slug: "wing" });

    expect(res.status).toBe(200);
    const meta = await imageMetadata(res);
    expect(meta.width).toBe(1200);
    expect(meta.height).toBe(630);
    // No cover reference resolved, so no upstream fetch.
    expect(calls).toHaveBeenCalledTimes(0);
  });

  test("cover-ref present but fetch failed: serves coverless, caches nothing, retries next time", async () => {
    // Distinct per-phase IPs so the phase-1 failure's 10-minute negative cache
    // in public-image can't suppress the phase-2 retry.
    const failUrl = "https://203.0.113.20/cover.png";
    const okUrl = "https://203.0.113.21/cover.png";
    let coverUrl = failUrl;
    rows = {
      ...noRows,
      exhibitionBySlug: async () => publishedExhibitionRow(),
      roomIds: async () => ["room-1"],
      placedArtworkIds: async () => ["art-1"],
      artwork: async () => remoteArtwork({ imageUrl: coverUrl }),
    };

    // Phase 1: the cover exists but upstream fails. A 404 aborts the fetch
    // ladder immediately (a 5xx would burn the 2s/8s backoffs).
    stubFetch(null, { status: 404 });

    const failed = await serveOgCard({ store: temp.store, rows, slug: "wing" });
    expect(failed.status).toBe(200);
    expect(failed.headers.get("Cache-Control")).toBe("no-store");
    const failedMeta = await imageMetadata(failed);
    expect(failedMeta.width).toBe(1200);
    expect(failedMeta.height).toBe(630);
    const cacheFile = cardFile(temp.root, "exh-1");
    // A transient cover failure must not freeze a coverless card in the cache.
    expect(await Bun.file(cacheFile).exists()).toBe(false);

    // Phase 2: the cover is fetchable again, so the card caches with it.
    coverUrl = okUrl;
    const calls = await stubImageFetch(600, 400);
    const ok = await serveOgCard({ store: temp.store, rows, slug: "wing" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("public, max-age=3600");
    // Once per phase.
    expect(calls).toHaveBeenCalledTimes(2);
    expect(await Bun.file(cacheFile).exists()).toBe(true);
  });
});

describe("serveOgCard — publish gate", () => {
  test("404s for an unpublished exhibition and writes no card", async () => {
    wireExhibition({ isPublished: false });
    const calls = await stubImageFetch(600, 400);

    const res = await serveOgCard({ store: temp.store, rows, slug: "wing" });

    expect(res.status).toBe(404);
    expect(calls).toHaveBeenCalledTimes(0);
    expect(await Bun.file(cardFile(temp.root, "exh-1")).exists()).toBe(false);
  });

  test("404s for a personal collection even when flagged published", async () => {
    wireExhibition({ kind: "personal", isPublished: true });
    const calls = await stubImageFetch(600, 400);

    const res = await serveOgCard({ store: temp.store, rows, slug: "wing" });

    expect(res.status).toBe(404);
    expect(calls).toHaveBeenCalledTimes(0);
  });

  test("404s for a missing exhibition", async () => {
    const res = await serveOgCard({ store: temp.store, rows, slug: "nope" });
    expect(res.status).toBe(404);
  });
});

describe("deleteExhibitionCacheFiles — card invalidation", () => {
  test("purges the cached card so the next share re-derives it", async () => {
    wireExhibition();
    await stubImageFetch(600, 400);

    await serveOgCard({ store: temp.store, rows, slug: "wing" });
    const cacheFile = cardFile(temp.root, "exh-1");
    expect(await Bun.file(cacheFile).exists()).toBe(true);

    await deleteExhibitionCacheFiles(temp.store, "exh-1");

    expect(await Bun.file(cacheFile).exists()).toBe(false);
  });
});
