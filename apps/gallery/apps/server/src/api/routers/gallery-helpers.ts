import { db } from "@aqt/gallery-db";
import { artwork } from "@aqt/gallery-db/schema/gallery";
import { env } from "@aqt/gallery-env/server";
import { TRPCError } from "@trpc/server";
import { and, eq, or } from "drizzle-orm";

/** All imagery is served by this API (downloaded + cached server-side);
 * the browser never fetches the stored source URLs directly. */
export function publicImageUrl(
  entity: "artwork" | "exhibition",
  id: string,
  variant: "full" | "mid" | "thumb" | "cover",
) {
  return `${env.SERVER_URL}/public-image/${entity}/${id}/${variant}`;
}

export function slugify(value: string) {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
}

/** The first of `base`, `base-2`, `base-3`… that `isTaken` rejects as free. */
export async function uniqueSlug(base: string, isTaken: (slug: string) => Promise<boolean>) {
  for (let i = 1; i <= 50; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    if (!(await isTaken(candidate))) return candidate;
  }
  return `${base}-${crypto.randomUUID().slice(0, 8)}`;
}

export function filenameTitle(filename: string) {
  return filename
    .replace(/\.[^/.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The artworks a user may see and hang: their own in any state, plus
 * anyone's published works. The explore wall and the hang mutations share
 * this so whatever the wall lists is guaranteed hangable. */
export function visibleToUser(userId: string) {
  return or(eq(artwork.userId, userId), eq(artwork.isPublished, true));
}

/** False for a patch that sets nothing, which Drizzle's `.set()` rejects. */
export function hasValues(patch: Record<string, unknown>) {
  return Object.values(patch).some((value) => value !== undefined);
}

export async function requireOwnArtwork(userId: string, artworkId: string) {
  const [own] = await db
    .select()
    .from(artwork)
    .where(and(eq(artwork.id, artworkId), eq(artwork.userId, userId)))
    .limit(1);
  if (!own) throw new TRPCError({ code: "NOT_FOUND", message: "Artwork not found" });
  return own;
}
