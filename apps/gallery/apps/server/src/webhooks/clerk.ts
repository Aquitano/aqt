import { db } from "@aqt/gallery-db";
import { exhibition } from "@aqt/gallery-db/schema/exhibition";
import { artist, artwork, tag, visit } from "@aqt/gallery-db/schema/gallery";
import { apiToken } from "@aqt/gallery-db/schema/tokens";
import { eq } from "drizzle-orm";

import { deleteArtworkFiles, deleteExhibitionCacheFiles } from "../media/delete-files";
import type { MediaStore } from "../media/store";
import { mapWithConcurrency } from "../media/upload";

/**
 * Remove everything a now-deleted Clerk user owns. Identities live in Clerk,
 * not in this database, so nothing cascades when an account is deleted there,
 * and its published exhibitions would stay publicly walkable. Stored media is
 * cleaned up after the rows are gone; a storage error must not fail the webhook.
 */
export async function purgeUserData(userId: string, store: MediaStore): Promise<void> {
  const { artworks, exhibitions } = await db.transaction(async (tx) => {
    // Cascades: media_asset, artwork_custom_field, artwork_tag, placement.
    const deletedArtworks = await tx
      .delete(artwork)
      .where(eq(artwork.userId, userId))
      .returning({ id: artwork.id });
    const deletedExhibitions = await tx
      .delete(exhibition)
      .where(eq(exhibition.createdBy, userId))
      .returning({ id: exhibition.id });
    await tx.delete(visit).where(eq(visit.userId, userId));
    await tx.delete(artist).where(eq(artist.userId, userId));
    await tx.delete(tag).where(eq(tag.userId, userId));
    await tx.delete(apiToken).where(eq(apiToken.userId, userId));
    return { artworks: deletedArtworks, exhibitions: deletedExhibitions };
  });

  await store.deletePrefix(`originals/${userId}/`).catch(() => {});
  await store.deletePrefix(`thumbs/${userId}/`).catch(() => {});
  // A few at a time: a user with thousands of works must not hold the response
  // until Clerk times out and retries the purge, nor flood the bucket.
  await mapWithConcurrency(artworks, 4, ({ id }) =>
    deleteArtworkFiles({ store, artworkId: id, assetKeys: [] }),
  );
  await mapWithConcurrency(exhibitions, 4, ({ id }) => deleteExhibitionCacheFiles(store, id));
}
