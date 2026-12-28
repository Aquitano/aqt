import { db } from "@aqt/gallery-db";
import { artist, artwork } from "@aqt/gallery-db/schema/gallery";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { protectedProcedure, router } from "../index";
import { hasValues, slugify, uniqueSlug } from "./gallery-helpers";

const artistSchema = z.object({
  name: z.string().min(1).max(160),
  bio: z.string().max(4000).nullable().optional(),
  birthYear: z.number().int().min(-5000).max(3000).nullable().optional(),
  deathYear: z.number().int().min(-5000).max(3000).nullable().optional(),
  nationality: z.string().max(120).nullable().optional(),
  portraitUrl: z.string().url().nullable().optional(),
});
type ArtistDetails = z.infer<typeof artistSchema>;

/** The slug is unique across users, so on a collision a new suffix is derived;
 * re-selecting the conflicting row could return another user's artist. */
async function createArtist(userId: string, details: ArtistDetails) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = await uniqueSlug(
      slugify(details.name) || "artist",
      async (candidate) => (await db.$count(artist, eq(artist.slug, candidate))) > 0,
    );
    const [created] = await db
      .insert(artist)
      .values({ ...details, id: crypto.randomUUID(), userId, slug })
      .onConflictDoNothing({ target: artist.slug })
      .returning();
    if (created) return created;
  }
  throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Failed to create artist" });
}

/** The caller's own artists plus seeded reference artists (`user_id` null),
 * which every user can read and link to but not edit. */
const linkableBy = (userId: string) => or(eq(artist.userId, userId), isNull(artist.userId));

/** Reuse one of the caller's own artists by name, then a seeded reference
 * artist, and only create a new one when none matches. */
export async function findOrCreateArtistByName(userId: string, details: ArtistDetails) {
  // An exact match on lower(), not ILIKE: upstream names may hold % or _.
  const matches = await db
    .select()
    .from(artist)
    .where(and(sql`lower(${artist.name}) = lower(${details.name})`, linkableBy(userId)));
  return (
    matches.find((row) => row.userId === userId) ??
    matches[0] ??
    (await createArtist(userId, details))
  );
}

export const artistsRouter = router({
  list: protectedProcedure
    .meta({
      mcp: {
        name: "list_artists",
        title: "List artists",
        description:
          "List artists you can link to a work — your own plus built-in reference artists. Use to reuse an existing artistId instead of creating duplicates.",
        readOnly: true,
      },
    })
    .query(({ ctx }) =>
      db.select().from(artist).where(linkableBy(ctx.session.user.id)).orderBy(asc(artist.name)),
    ),

  create: protectedProcedure
    .meta({
      mcp: {
        name: "create_artist",
        title: "Create artist",
        description:
          "Create a reusable artist (name + optional bio, dates, nationality, portrait) without linking it to anything. To attribute works, prefer link_artist, which find-or-creates by name and links in one step. Returns the new artist incl. id.",
      },
    })
    .input(artistSchema)
    .mutation(({ ctx, input }) => createArtist(ctx.session.user.id, input)),

  linkByName: protectedProcedure
    .meta({
      mcp: {
        name: "link_artist",
        title: "Link an artist to artworks",
        description:
          "The one-step way to attribute works: find-or-create an artist by name and link it to one or more artworks at once. Reuses an existing artist of the same name (your own or a built-in reference artist) instead of duplicating, and only creates one — with any bio/dates you pass — when none matches. Pass every artworkId by the same creator to attribute them together. Prefer this over create_artist + update_artwork.artistId. To unlink, call update_artwork with artistId: null.",
        idempotent: true,
      },
    })
    .input(artistSchema.extend({ artworkIds: z.array(z.string().min(1)).min(1).max(50) }))
    .mutation(async ({ ctx, input: { artworkIds, ...details } }) => {
      const userId = ctx.session.user.id;
      const requested = [...new Set(artworkIds)];
      const isTarget = and(eq(artwork.userId, userId), inArray(artwork.id, requested));

      // Surface unknown ids rather than silently linking a subset.
      const owned = await db.select({ id: artwork.id }).from(artwork).where(isTarget);
      const ownedIds = new Set(owned.map((row) => row.id));
      const missing = requested.filter((id) => !ownedIds.has(id));
      if (missing.length > 0) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Artwork not found: ${missing.join(", ")}`,
        });
      }

      const target = await findOrCreateArtistByName(userId, details);
      await db.update(artwork).set({ artistId: target.id }).where(isTarget);
      return { artist: target, linkedArtworkIds: requested };
    }),

  /** The slug stays on rename so existing links stay valid. */
  update: protectedProcedure
    .input(artistSchema.partial().extend({ artistId: z.string().min(1) }))
    .mutation(async ({ ctx, input: { artistId, ...patch } }) => {
      const own = and(eq(artist.id, artistId), eq(artist.userId, ctx.session.user.id));
      const [row] = hasValues(patch)
        ? await db.update(artist).set(patch).where(own).returning()
        : await db.select().from(artist).where(own);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Artist not found" });
      return row;
    }),

  /** artwork.artist_id is ON DELETE SET NULL, so this unlinks its works. */
  delete: protectedProcedure
    .input(z.object({ artistId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const [deleted] = await db
        .delete(artist)
        .where(and(eq(artist.id, input.artistId), eq(artist.userId, ctx.session.user.id)))
        .returning({ id: artist.id });
      if (!deleted) throw new TRPCError({ code: "NOT_FOUND", message: "Artist not found" });
      return { ok: true };
    }),
});
