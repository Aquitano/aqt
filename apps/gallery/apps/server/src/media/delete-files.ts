import { ogCardKey } from "./og-card";
import { publicImageCacheTargets } from "./public-image";
import type { MediaStore } from "./store";

/**
 * Removes the stored artefacts a database delete leaves behind. The FK cascades
 * clear the rows; nothing else removes the originals, thumbnails or
 * proxied-image cache, so deleted images would stay in storage forever.
 */

/** Never throws: the rows are already gone, so failing the request would only
 * make a successful delete look broken. The log surfaces a real storage fault. */
async function deleteKeys(store: MediaStore, keys: readonly string[]): Promise<void> {
  await Promise.all(
    keys.map((key) =>
      store.delete(key).catch((error: unknown) => {
        console.error(`Failed to remove media object ${key}:`, error);
      }),
    ),
  );
}

/** `assetKeys` are the originals and thumbnails, read before the cascade. */
export function deleteArtworkFiles(opts: {
  store: MediaStore;
  artworkId: string;
  assetKeys: ReadonlyArray<string>;
}): Promise<void> {
  return deleteKeys(opts.store, [
    ...opts.assetKeys,
    ...publicImageCacheTargets("artwork", opts.artworkId),
  ]);
}

/** For an artwork that keeps its files but serves another image, e.g. after
 * swapping the primary asset: the cache is keyed by artwork id, not asset id. */
export function deleteArtworkCacheFiles(opts: {
  store: MediaStore;
  artworkId: string;
}): Promise<void> {
  return deleteKeys(opts.store, publicImageCacheTargets("artwork", opts.artworkId));
}

export function deleteExhibitionCacheFiles(store: MediaStore, id: string): Promise<void> {
  return deleteKeys(store, [...publicImageCacheTargets("exhibition", id), ogCardKey(id)]);
}

/** For edits that change the share card's inputs but not the cover proxy. */
export function deleteOgCard(store: MediaStore, exhibitionId: string): Promise<void> {
  return deleteKeys(store, [ogCardKey(exhibitionId)]);
}
