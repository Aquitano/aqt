import { db } from "@aqt/gallery-db";
import { artworkTag, tag } from "@aqt/gallery-db/schema/gallery";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";

import { protectedProcedure, router } from "../index";
import { requireOwnArtwork } from "./gallery-helpers";

export const setArtworkTagsSchema = z.object({
  artworkId: z.string().min(1),
  tagNames: z.array(z.string().min(1).max(100)).max(50),
});

/** The stored identity of a tag: names that share a slug are one tag. Changing
 * this orphans existing rows. */
function tagSlug(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)+/g, "");
}

/** Replace an artwork's tags with the named set, creating tags on demand. */
export async function replaceArtworkTags(
  userId: string,
  { artworkId, tagNames }: z.infer<typeof setArtworkTagsSchema>,
) {
  await requireOwnArtwork(userId, artworkId);
  // "Art" and "art" collapse to one tag; the first spelling wins.
  const bySlug = new Map<string, string>();
  for (const name of tagNames) {
    const slug = tagSlug(name);
    if (!bySlug.has(slug)) bySlug.set(slug, name);
  }
  return db.transaction(async (tx) => {
    await tx.delete(artworkTag).where(eq(artworkTag.artworkId, artworkId));
    if (bySlug.size === 0) return [];
    // The no-op update makes the upsert return existing tags as well as new ones. It
    // locks them, so every writer takes them in slug order or two can deadlock.
    const tags = await tx
      .insert(tag)
      .values(
        [...bySlug]
          .toSorted(([a], [b]) => (a < b ? -1 : 1))
          .map(([slug, name]) => ({ id: crypto.randomUUID(), userId, name, slug })),
      )
      .onConflictDoUpdate({ target: [tag.userId, tag.slug], set: { userId } })
      .returning();
    await tx.insert(artworkTag).values(tags.map((row) => ({ artworkId, tagId: row.id })));
    return tags;
  });
}

export const tagsRouter = router({
  list: protectedProcedure
    .meta({
      mcp: {
        name: "list_tags",
        title: "List tags",
        description: "List the tags the user has defined.",
        readOnly: true,
      },
    })
    .query(({ ctx }) =>
      db.select().from(tag).where(eq(tag.userId, ctx.session.user.id)).orderBy(asc(tag.name)),
    ),

  setArtworkTags: protectedProcedure
    .meta({
      mcp: {
        name: "set_artwork_tags",
        title: "Set artwork tags",
        description:
          "Replace an artwork's tags with the given names (created on demand). Pass an empty array to clear all tags.",
      },
    })
    .input(setArtworkTagsSchema)
    .mutation(({ ctx, input }) => replaceArtworkTags(ctx.session.user.id, input)),
});
