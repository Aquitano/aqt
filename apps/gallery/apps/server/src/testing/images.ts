import { afterEach, beforeEach, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import sharp from "sharp";

import type { MediaRows } from "../media/rows";
import { createDiskStore, type MediaStore } from "../media/store";

type ArtworkRow = NonNullable<Awaited<ReturnType<MediaRows["artwork"]>>>;

/** A media store on a fresh temp directory for each test. */
export function useTempStore() {
  const temp = { root: "", store: createDiskStore("") as MediaStore };
  beforeEach(async () => {
    temp.root = await mkdtemp(path.join(tmpdir(), "gallery-media-test-"));
    temp.store = createDiskStore(temp.root);
  });
  afterEach(() => rm(temp.root, { recursive: true, force: true }));
  return temp;
}

export function solidPng(width: number, height: number) {
  const background = { r: 90, g: 40, b: 20 };
  return sharp({ create: { width, height, channels: 3, background } })
    .png()
    .toBuffer();
}

/** Answers every upstream fetch the same way. Restore it with `mock.restore()`;
 * its call count shows whether a cache was used. */
export function stubFetch(body: Buffer | null, init: ResponseInit) {
  const answer = async () => new Response(body && new Uint8Array(body), init);
  return spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(answer, { preconnect: globalThis.fetch.preconnect }),
  );
}

export async function stubImageFetch(width: number, height: number) {
  return stubFetch(await solidPng(width, height), { headers: { "Content-Type": "image/png" } });
}

export async function imageMetadata(res: Response) {
  return sharp(Buffer.from(await res.arrayBuffer())).metadata();
}

export const noRows: MediaRows = {
  artwork: async () => undefined,
  mediaAsset: async () => undefined,
  exhibitionCover: async () => undefined,
  exhibitionBySlug: async () => undefined,
  roomIds: async () => [],
  placedArtworkIds: async () => [],
};

/** A published artwork whose image comes from a remote URL. That is a literal
 * public IP, so the SSRF guard checks it without a DNS lookup. */
export function remoteArtwork(over: Partial<ArtworkRow> = {}): ArtworkRow {
  return {
    imageUrl: "https://203.0.113.7/big.png",
    thumbnailUrl: null,
    isPublished: true,
    userId: "owner-1",
    primaryAssetId: null,
    ...over,
  };
}
