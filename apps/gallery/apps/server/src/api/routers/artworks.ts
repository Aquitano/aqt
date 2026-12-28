import { db } from "@aqt/gallery-db";
import {
  artist,
  artwork,
  artworkCustomField,
  artworkTag,
  artworkTypes,
  mediaAsset,
  tag,
} from "@aqt/gallery-db/schema/gallery";
import { TRPCError } from "@trpc/server";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { deleteArtworkCacheFiles, deleteArtworkFiles } from "../../media/delete-files";
import { fetchMuseumObject, guessArtworkType, parseMuseumUrl } from "../../media/museum-import";
import { mediaKey } from "../../media/paths";
import { warmArtworkImages } from "../../media/public-image";
import { mediaRows } from "../../media/rows";
import { mediaStore } from "../../media/store";
import { importMediaFromUrls, mapWithConcurrency } from "../../media/upload";
import { importRateLimiter } from "../../rate-limit";
import { protectedProcedure, router } from "../index";
import { findOrCreateArtistByName } from "./artists";
import { hasValues, requireOwnArtwork, visibleToUser } from "./gallery-helpers";
import { replaceArtworkTags, setArtworkTagsSchema } from "./tags";

/** First 3–4 digit run in a free-text year ("c. 1920", "1484-1486" → 1920,
 * 1484). Null when there's no parseable year, which excludes a work from a
 * year-range filter. */
function parseYear(year: string | null): number | null {
  if (!year) return null;
  const match = year.match(/\d{3,4}/);
  return match ? Number.parseInt(match[0], 10) : null;
}

/** Midnight UTC after the given date — the exclusive upper bound that makes a
 * date-only `seenTo` include every instant of that day. */
function nextDay(iso: string): Date {
  const d = new Date(iso);
  d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

const isoDate = z.string().refine((value) => !Number.isNaN(new Date(value).getTime()), {
  message: 'must be an ISO date like "2024-01-31"',
});

/**
 * Every editable field is optional so a caller can patch a subset (an agent
 * setting only `description` and `funFacts`, say) without touching the rest.
 * A field that is *present and null* clears the column; a field that is
 * *absent* leaves it untouched. The web detail editor always sends the full
 * set, so its behaviour is unchanged.
 */
const artworkDetailSchema = z.object({
  title: z.string().min(1).optional(),
  artist: z.string().nullable().optional(),
  artistId: z.string().nullable().optional(),
  artworkType: z.enum(artworkTypes).optional(),
  year: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Free-text display year, e.g. "1889", "c. 1920", "1484-1486". Stored verbatim — not parsed or validated as a date.',
    ),
  medium: z.string().nullable().optional(),
  dimensions: z.string().nullable().optional(),
  // Date-typed column: reject unparseable strings here so the caller gets a
  // clear validation error instead of a cryptic Invalid Date at the DB layer.
  seenAt: z
    .string()
    .refine((value) => !Number.isNaN(new Date(value).getTime()), {
      message:
        'seenAt must be an ISO date like "2024-01-31" (the date you saw the work, not a place).',
    })
    .nullable()
    .optional()
    .describe(
      "The date the owner saw the work, as an ISO date (YYYY-MM-DD). Date-typed, not a place or note. Use year for the creation date.",
    ),
  rating: z.number().int().min(0).max(5).nullable().optional(),
  review: z.string().nullable().optional(),
  thoughts: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  story: z.string().nullable().optional(),
  funFacts: z.array(z.string()).nullable().optional(),
  sourceUrl: z.string().nullable().optional(),
});

const artworkUpdateSchema = artworkDetailSchema.extend({
  artworkId: z.string().min(1),
});

const customFieldSchema = z.object({
  label: z.string().min(1),
  value: z.string(),
  position: z
    .number()
    .int()
    .optional()
    .describe("Sort position; defaults to the entry's index in the array."),
});

const artworkDetailsSchema = artworkDetailSchema.extend({
  tagNames: setArtworkTagsSchema.shape.tagNames.optional(),
  customFields: z.array(customFieldSchema).optional(),
});

/** One `import_artworks_from_urls` item: the image URL to download plus (all
 * optional) the metadata the new artwork should carry. The same fields as
 * `update_artwork`, so an agent can import image + details in one call instead
 * of import → enrich. */
const importItemSchema = artworkDetailsSchema.extend({
  url: z.string().url().describe("The image URL to download into the archive."),
  title: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("Display title for the new artwork. Defaults to the image filename."),
});

/** A linked artist must be one the caller can see — their own or a seeded
 * global artist (`user_id` null). Stops one user pointing an artwork at
 * another user's private artist. */
async function assertArtistLinkable(artistId: string, userId: string) {
  const rows = await db
    .select({ id: artist.id })
    .from(artist)
    .where(and(eq(artist.id, artistId), or(eq(artist.userId, userId), isNull(artist.userId))))
    .limit(1);
  if (!rows[0]) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Artist not found" });
  }
}

/** Remove an artwork, its cascading rows and its stored files. Returns whether
 * the caller owned one to remove. */
async function purgeArtwork(userId: string, artworkId: string) {
  // The FK cascade drops the media_asset rows, so read their paths first.
  const assets = await db
    .select({ storagePath: mediaAsset.storagePath, thumbnailPath: mediaAsset.thumbnailPath })
    .from(mediaAsset)
    .where(and(eq(mediaAsset.artworkId, artworkId), eq(mediaAsset.userId, userId)));
  const deleted = await db
    .delete(artwork)
    .where(and(eq(artwork.id, artworkId), eq(artwork.userId, userId)))
    .returning({ id: artwork.id });
  if (deleted.length === 0) return false;
  await deleteArtworkFiles({
    store: mediaStore,
    artworkId,
    assetKeys: assets.flatMap((a) => [mediaKey(a.storagePath), mediaKey(a.thumbnailPath)]),
  });
  return true;
}

/** Patch an artwork's editable columns. A patch that matches no owned row is an
 * error, not a no-op, so an agent calling with a wrong id notices. */
async function updateArtwork(
  userId: string,
  { artworkId, seenAt, ...fields }: z.infer<typeof artworkUpdateSchema>,
) {
  const existing = await requireOwnArtwork(userId, artworkId);
  if (fields.artistId) await assertArtistLinkable(fields.artistId, userId);
  const patch = { ...fields, seenAt: typeof seenAt === "string" ? new Date(seenAt) : seenAt };
  if (!hasValues(patch)) return existing;
  const [updated] = await db
    .update(artwork)
    .set(patch)
    .where(eq(artwork.id, artworkId))
    .returning();
  return updated;
}

/** Replace an artwork's custom label/value rows in array order. */
async function replaceCustomFields(
  userId: string,
  artworkId: string,
  fields: z.infer<typeof customFieldSchema>[],
) {
  await requireOwnArtwork(userId, artworkId);
  return db.transaction(async (tx) => {
    await tx.delete(artworkCustomField).where(eq(artworkCustomField.artworkId, artworkId));
    if (fields.length === 0) return [];
    return tx
      .insert(artworkCustomField)
      .values(
        fields.map((field, index) => ({
          ...field,
          id: crypto.randomUUID(),
          artworkId,
          position: field.position ?? index,
        })),
      )
      .returning();
  });
}

/** Everything `enrich` and the importers can set on one artwork. */
async function applyDetails(
  userId: string,
  artworkId: string,
  { tagNames, customFields, ...fields }: z.infer<typeof artworkDetailsSchema>,
) {
  if (hasValues(fields)) await updateArtwork(userId, { artworkId, ...fields });
  if (tagNames) await replaceArtworkTags(userId, { artworkId, tagNames });
  if (customFields) await replaceCustomFields(userId, artworkId, customFields);
}

/** Items of a batch are independent, so they run a few at a time: a 50-item
 * call isn't ~150 strictly sequential round trips. */
const BATCH_CONCURRENCY = 5;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Imports fetch arbitrary upstream URLs server-side, so throttle by image count
 * (covers the HTTP API and the MCP tools, which share these procedures). */
function chargeImportBudget(userId: string, images: number) {
  const limit = importRateLimiter.check(userId, images);
  if (limit.ok) return;
  throw new TRPCError({
    code: "TOO_MANY_REQUESTS",
    message: `Import rate limit reached — try again in ${Math.ceil(limit.retryAfterMs / 1000)}s.`,
  });
}

/** Undo an import whose details could not be applied, so a failed item leaves no
 * half-imported draft behind. */
async function rollbackOnError(userId: string, artworkId: string, apply: () => Promise<void>) {
  try {
    await apply();
  } catch (error) {
    await purgeArtwork(userId, artworkId).catch(() => {});
    throw error;
  }
}

function warmImages(ownerId: string, artworkIds: string[]) {
  void warmArtworkImages({ store: mediaStore, rows: mediaRows, ownerId, artworkIds });
}

/** Relative image paths for the owner-facing API. An uploaded asset streams from
 * the owner-auth /media route; external images, and every other user's work, go
 * through the public proxy, which also serves the owner's own drafts. */
function imagePaths(artworkId: string, assetId: string | null, hasExternal: boolean) {
  if (assetId) {
    return {
      thumbnailUrl: `/media/${assetId}/thumb`,
      originalUrl: `/media/${assetId}/original`,
    };
  }
  if (!hasExternal) return null;
  return {
    thumbnailUrl: `/public-image/artwork/${artworkId}/thumb`,
    originalUrl: `/public-image/artwork/${artworkId}/full`,
  };
}

export const artworksRouter = router({
  list: protectedProcedure
    .meta({
      mcp: {
        name: "list_artworks",
        title: "List artworks",
        description:
          "List artworks (newest first by default). scope 'mine' (default) is the user's own archive in any state; scope 'all' adds every published work by anyone, own works first, which is exactly the set the user may hang. Use to find artworkIds before editing or hanging them. Filters combine (AND): query (title/artist substring), artworkType, artistId (a linked artist), ratingMin/ratingMax (0–5 private rating), seenFrom/seenTo (ISO dates the work was seen), and yearFrom/yearTo (creation year parsed from the free-text year). A rating, seen, or year bound excludes works that lack that value; rating and seen are private, so they only ever match the user's own works.",
        readOnly: true,
      },
    })
    .input(
      z
        .object({
          scope: z.enum(["mine", "all"]).default("mine"),
          query: z.string().optional(),
          tagId: z.string().optional(),
          artistId: z.string().optional(),
          artworkType: z.enum(artworkTypes).optional(),
          ratingMin: z.number().int().min(0).max(5).optional(),
          ratingMax: z.number().int().min(0).max(5).optional(),
          seenFrom: isoDate.optional().describe("Earliest seen date, ISO (YYYY-MM-DD)."),
          seenTo: isoDate.optional().describe("Latest seen date, ISO (YYYY-MM-DD)."),
          yearFrom: z.number().int().optional().describe("Earliest creation year, inclusive."),
          yearTo: z.number().int().optional().describe("Latest creation year, inclusive."),
          sort: z.enum(["newest", "oldest", "title", "rating"]).default("newest"),
          // Optional pagination; omitted = the full set. `cursor` is the row
          // offset of the page, named so tRPC infinite queries can drive it.
          // The year-range filter still runs in JS post-fetch, so a page may
          // return fewer than `limit` rows once a year bound is applied.
          limit: z.number().int().min(1).max(200).optional(),
          cursor: z.number().int().min(0).optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const isOwn = eq(artwork.userId, userId);
      const everyone = input?.scope === "all";
      // Rating and seen date are the owner's private annotations, so a bound
      // on them must never match (and thereby reveal) another user's values.
      const ownOnly = (filter: SQL) => (everyone ? and(isOwn, filter) : filter);
      const filters = [
        everyone ? visibleToUser(userId) : isOwn,
        isNull(artwork.deletedAt),
        input?.artworkType ? eq(artwork.artworkType, input.artworkType) : undefined,
        input?.artistId ? eq(artwork.artistId, input.artistId) : undefined,
        input?.ratingMin != null ? ownOnly(gte(artwork.rating, input.ratingMin)) : undefined,
        input?.ratingMax != null ? ownOnly(lte(artwork.rating, input.ratingMax)) : undefined,
        input?.seenFrom ? ownOnly(gte(artwork.seenAt, new Date(input.seenFrom))) : undefined,
        // seenAt is a timestamp; treat a date-only seenTo as inclusive of the
        // whole day by bounding below the next midnight.
        input?.seenTo ? ownOnly(lt(artwork.seenAt, nextDay(input.seenTo))) : undefined,
        input?.query
          ? or(ilike(artwork.title, `%${input.query}%`), ilike(artwork.artist, `%${input.query}%`))
          : undefined,
        // Tag membership pushed into SQL (correlated EXISTS) so the DB returns
        // only matching rows instead of fetching the whole archive and
        // filtering in JS. tag.userId scopes it to the caller's own tags.
        input?.tagId
          ? exists(
              db
                .select({ one: sql`1` })
                .from(artworkTag)
                .innerJoin(tag, eq(tag.id, artworkTag.tagId))
                .where(
                  and(
                    eq(artworkTag.artworkId, artwork.id),
                    eq(tag.id, input.tagId),
                    eq(tag.userId, userId),
                  ),
                ),
            )
          : undefined,
      ].filter((filter) => filter !== undefined);

      // Unrated works sort last, and archivedAt breaks ties so paging is stable.
      const newest = desc(artwork.archivedAt);
      const sortBy = {
        newest: [newest],
        oldest: [asc(artwork.archivedAt)],
        title: [asc(artwork.title), newest],
        rating: [sql`${artwork.rating} desc nulls last`, newest],
      }[input?.sort ?? "newest"];

      const rows = await db
        .select({
          id: artwork.id,
          userId: artwork.userId,
          title: artwork.title,
          artist: artwork.artist,
          artworkType: artwork.artworkType,
          year: artwork.year,
          dimensions: artwork.dimensions,
          rating: artwork.rating,
          archivedAt: artwork.archivedAt,
          imageUrl: artwork.imageUrl,
          externalThumbUrl: artwork.thumbnailUrl,
          imageWidth: artwork.imageWidth,
          imageHeight: artwork.imageHeight,
          asset: mediaAsset,
        })
        .from(artwork)
        .leftJoin(mediaAsset, eq(mediaAsset.id, artwork.primaryAssetId))
        .where(and(...filters))
        // Across everyone, own works lead like the spaces wall.
        .orderBy(...(everyone ? [desc(isOwn), ...sortBy] : sortBy))
        .limit(input?.limit ?? Number.MAX_SAFE_INTEGER)
        .offset(input?.cursor ?? 0);

      // Year is free text ("c. 1920", "1484-1486"), so the range runs in JS off
      // a parsed leading year, and a work without one is excluded.
      const { yearFrom = -Infinity, yearTo = Infinity } = input ?? {};
      const inRange =
        Number.isFinite(yearFrom) || Number.isFinite(yearTo)
          ? rows.filter((row) => {
              const year = parseYear(row.year);
              return year !== null && year >= yearFrom && year <= yearTo;
            })
          : rows;

      const tagRows = await db
        .select({ artworkId: artworkTag.artworkId, id: tag.id, name: tag.name, slug: tag.slug })
        .from(artworkTag)
        .innerJoin(tag, eq(tag.id, artworkTag.tagId))
        .where(
          and(
            inArray(
              artworkTag.artworkId,
              inRange.map((row) => row.id),
            ),
            eq(tag.userId, userId),
          ),
        );
      const tagsByArtwork = Map.groupBy(tagRows, (row) => row.artworkId);

      return inRange.map((row) => {
        const own = row.userId === userId;
        const ownAsset = own ? row.asset : null;
        const image = imagePaths(
          row.id,
          ownAsset?.id ?? null,
          Boolean(row.asset || row.imageUrl || row.externalThumbUrl),
        );
        return {
          id: row.id,
          isOwn: own,
          title: row.title,
          artist: row.artist,
          artworkType: row.artworkType,
          year: row.year,
          dimensions: row.dimensions,
          rating: own ? row.rating : null,
          archivedAt: row.archivedAt,
          assetId: ownAsset?.id ?? null,
          mimeType: ownAsset?.mimeType ?? null,
          width: row.asset?.width ?? row.imageWidth,
          height: row.asset?.height ?? row.imageHeight,
          thumbnailUrl: image?.thumbnailUrl ?? null,
          originalUrl: image?.originalUrl ?? null,
          tags: (tagsByArtwork.get(row.id) ?? []).map(({ id, name, slug }) => ({ id, name, slug })),
        };
      });
    }),

  get: protectedProcedure
    .meta({
      mcp: {
        name: "get_artwork",
        title: "Get artwork",
        description: "Fetch one artwork with all its details, custom fields and tags.",
        readOnly: true,
      },
    })
    .input(z.object({ artworkId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const [item] = await db
        .select()
        .from(artwork)
        .where(
          and(
            eq(artwork.id, input.artworkId),
            eq(artwork.userId, ctx.session.user.id),
            isNull(artwork.deletedAt),
          ),
        )
        .limit(1);
      if (!item) return null;

      const [assets, customFields, tags] = await Promise.all([
        db.select().from(mediaAsset).where(eq(mediaAsset.artworkId, item.id)),
        db
          .select()
          .from(artworkCustomField)
          .where(eq(artworkCustomField.artworkId, item.id))
          .orderBy(asc(artworkCustomField.position)),
        db
          .select({ id: tag.id, name: tag.name, slug: tag.slug })
          .from(artworkTag)
          .innerJoin(tag, eq(tag.id, artworkTag.tagId))
          .where(eq(artworkTag.artworkId, item.id)),
      ]);
      return {
        artwork: item,
        image: imagePaths(
          item.id,
          assets[0]?.id ?? null,
          Boolean(item.imageUrl || item.thumbnailUrl),
        ),
        mediaAssets: assets.map((asset) => ({
          ...asset,
          thumbnailUrl: `/media/${asset.id}/thumb`,
          originalUrl: `/media/${asset.id}/original`,
        })),
        customFields,
        tags,
      };
    }),

  update: protectedProcedure
    .meta({
      mcp: {
        name: "update_artwork",
        title: "Update artwork details",
        description:
          "Set any subset of an artwork's details. Omitted fields are left untouched; an explicit null clears a field. See gallery://guide for the field reference and the artworkType enum.",
        idempotent: true,
      },
    })
    .input(artworkUpdateSchema)
    .mutation(({ ctx, input }) => updateArtwork(ctx.session.user.id, input)),

  enrich: protectedProcedure
    .meta({
      mcp: {
        name: "enrich_artworks",
        title: "Enrich many artworks at once",
        description:
          "Patch details, tags, and custom fields for up to 50 artworks in a single call — the batch form of update_artwork + set_artwork_tags + set_artwork_custom_fields. Use this right after import_artworks_from_urls instead of one update per piece. Per item: any artwork fields to set (same as update_artwork), an optional tagNames array (replaces that artwork's tags), and an optional customFields array (replaces its label/value rows). Items are applied independently — the result lists { artworkId, ok, error } per item, so a few failures don't sink the rest.",
      },
    })
    .input(
      z.object({
        items: z
          .array(artworkDetailsSchema.extend({ artworkId: z.string().min(1) }))
          .min(1)
          .max(50),
      }),
    )
    .mutation(async ({ ctx, input }) => ({
      results: await mapWithConcurrency(
        input.items,
        BATCH_CONCURRENCY,
        async ({ artworkId, ...details }) => {
          try {
            await applyDetails(ctx.session.user.id, artworkId, details);
            return { artworkId, ok: true as const };
          } catch (error) {
            return { artworkId, ok: false as const, error: errorMessage(error) };
          }
        },
      ),
    })),

  /** Soft-delete: hide the artwork from the archive and the public render
   * but keep it (and its files) restorable. `purge` is the irreversible
   * counterpart that frees the storage. */
  delete: protectedProcedure
    .meta({
      mcp: {
        name: "delete_artwork",
        title: "Delete an artwork",
        description:
          "Soft-delete an artwork: it disappears from the archive and from any published exhibition, but is recoverable with restore_artwork until you purge_artwork it. Use this to clean up bad imports.",
        idempotent: true,
      },
    })
    .input(z.object({ artworkId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const updated = await db
        .update(artwork)
        .set({ deletedAt: new Date() })
        .where(
          and(
            eq(artwork.id, input.artworkId),
            eq(artwork.userId, userId),
            isNull(artwork.deletedAt),
          ),
        )
        .returning({ id: artwork.id });
      // An id the caller doesn't own (or already deleted) is a no-op success
      // so retries stay idempotent.
      return { ok: true, deleted: updated.length > 0 };
    }),

  restore: protectedProcedure
    .meta({
      mcp: {
        name: "restore_artwork",
        title: "Restore a deleted artwork",
        description:
          "Undo a delete_artwork: bring a soft-deleted artwork back into the archive. It reappears in whatever rooms it was hung in.",
        idempotent: true,
      },
    })
    .input(z.object({ artworkId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await requireOwnArtwork(ctx.session.user.id, input.artworkId);
      const [restored] = await db
        .update(artwork)
        .set({ deletedAt: null })
        .where(eq(artwork.id, input.artworkId))
        .returning();
      return restored;
    }),

  purge: protectedProcedure
    .meta({
      mcp: {
        name: "purge_artwork",
        title: "Permanently delete an artwork",
        description:
          "Irreversibly remove an artwork and its image files, and drop it from every room. Cannot be undone — prefer delete_artwork unless the user explicitly wants it gone for good.",
        destructive: true,
        idempotent: true,
      },
    })
    .input(z.object({ artworkId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => ({
      ok: true,
      purged: await purgeArtwork(ctx.session.user.id, input.artworkId),
    })),

  setPrimaryAsset: protectedProcedure
    .meta({
      mcp: {
        name: "set_primary_asset",
        title: "Set an artwork's primary image",
        description:
          "Choose which of an artwork's uploaded media assets is its hero image — the one shown in the grids and on the 3D wall. The asset must belong to that artwork (see get_artwork → mediaAssets[].id).",
        idempotent: true,
      },
    })
    .input(z.object({ artworkId: z.string().min(1), assetId: z.string().min(1) }))
    .mutation(async ({ ctx, input: { artworkId, assetId } }) => {
      const userId = ctx.session.user.id;
      const isMember = and(
        eq(mediaAsset.id, assetId),
        eq(mediaAsset.artworkId, artworkId),
        eq(mediaAsset.userId, userId),
      );
      if ((await db.$count(mediaAsset, isMember)) === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Asset does not belong to this artwork",
        });
      }
      const [updated] = await db
        .update(artwork)
        .set({ primaryAssetId: assetId })
        .where(and(eq(artwork.id, artworkId), eq(artwork.userId, userId)))
        .returning();
      // The capped-webp cache is keyed by artwork id, so it still holds the
      // previous asset's pixels, and published works serve it immutable.
      await deleteArtworkCacheFiles({ store: mediaStore, artworkId });
      warmImages(userId, [artworkId]);
      return updated;
    }),

  bulkUpdate: protectedProcedure
    .input(
      z.object({
        artworks: z.array(
          z.object({ artworkId: z.string().min(1), artworkType: z.enum(artworkTypes) }),
        ),
      }),
    )
    .mutation(({ ctx, input }) =>
      db.transaction(async (tx) => {
        for (const { artworkId, artworkType } of input.artworks) {
          await tx
            .update(artwork)
            .set({ artworkType })
            .where(and(eq(artwork.id, artworkId), eq(artwork.userId, ctx.session.user.id)));
        }
      }),
    ),

  /** Each URL is downloaded once and stored as a media asset, the same as an
   * upload, so the gallery never relies on the third-party URL afterwards. */
  importFromUrl: protectedProcedure
    .meta({
      mcp: {
        name: "import_artworks_from_urls",
        title: "Import artworks from URLs",
        description:
          "Download remote image URLs into the user's archive (1–25 at a time). Each image is fetched once and stored locally, becoming a new unpublished artwork. Each item may also carry the same metadata as update_artwork — title, artist, artistId, artworkType, year, medium, dimensions, description, story, funFacts, rating/review/thoughts, seenAt, sourceUrl — plus tagNames and customFields, which are written onto the freshly imported artwork in the same call (so a JSON manifest can be imported without a follow-up enrich step). Returns the new artworkId + title per item; items whose metadata could not be applied are removed and listed in `failed` per item. Metadata-only fields are still optional — import bare URLs and follow up with enrich_artworks if you prefer.",
      },
    })
    .input(z.object({ items: z.array(importItemSchema).min(1).max(25) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      chargeImportBudget(userId, input.items.length);
      const result = await importMediaFromUrls({ items: input.items, store: mediaStore, userId });
      if (!result.ok) {
        throw new TRPCError({ code: "BAD_REQUEST", message: result.error });
      }

      // uploaded[i] is the artwork for items[i].
      const outcomes = await mapWithConcurrency(
        result.uploaded.map((uploaded, i) => ({ ...uploaded, item: input.items[i] })),
        BATCH_CONCURRENCY,
        async ({ artworkId, title, item }) => {
          const { url = "", title: _stored, ...details } = item ?? {};
          try {
            await rollbackOnError(userId, artworkId, () =>
              applyDetails(userId, artworkId, details),
            );
            return { imported: { artworkId, title } };
          } catch (error) {
            return { failed: { url, error: errorMessage(error) } };
          }
        },
      );
      const imported = outcomes.flatMap((o) => o.imported ?? []);
      const failed = outcomes.flatMap((o) => o.failed ?? []);
      warmImages(
        userId,
        imported.map((a) => a.artworkId),
      );
      return failed.length > 0 ? { imported, failed } : { imported };
    }),

  importFromMuseumObject: protectedProcedure
    .meta({
      mcp: {
        name: "import_from_museum_object",
        title: "Import an enriched artwork from a museum / Wikidata object",
        description:
          'One-call enriched import (1–10 objects) from a public collection API: the Met (source "met", numeric objectId), the Art Institute of Chicago ("artic", numeric objectId), or Wikidata ("wikidata", a Q-number). Per item pass { source, objectId } or just a { url } to one of those object pages. Each object\'s title, artist, year, medium, dimensions, description and credit are fetched and written onto a freshly-imported artwork, and its image is downloaded into the archive — so the dimensions become a real-world size in the 3D museum instead of a guessed aspect ratio, and you don\'t have to fill every field by hand. By default it also find-or-creates and links a structured artist (set linkArtist false to skip). Returns { results: [{ ok, source, objectId, artworkId, title, artistId } | { ok:false, ref, error }] } — items apply independently. Follow up with update_artwork only to fill gaps (e.g. a story).',
      },
    })
    .input(
      z.object({
        items: z
          .array(
            z
              .object({
                source: z.enum(["met", "artic", "wikidata"]).optional(),
                objectId: z
                  .string()
                  .min(1)
                  .max(64)
                  .optional()
                  .describe(
                    "The object id within the source: Met objectID, Art Institute id, or Wikidata Q-number. Omit if you pass url.",
                  ),
                url: z
                  .string()
                  .url()
                  .optional()
                  .describe(
                    "An object page URL on metmuseum.org, artic.edu, or wikidata.org — parsed into source + objectId. Use instead of source/objectId.",
                  ),
              })
              .refine((v) => Boolean(v.url) || Boolean(v.source && v.objectId), {
                message: "Provide either url, or both source and objectId",
              }),
          )
          .min(1)
          .max(10),
        linkArtist: z
          .boolean()
          .default(true)
          .describe(
            "Find-or-create and link a structured artist from the object's creator (default true).",
          ),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      chargeImportBudget(userId, input.items.length);

      const importOne = async (item: (typeof input.items)[number]) => {
        const resolved = item.url
          ? parseMuseumUrl(item.url)
          : item.source && item.objectId
            ? { source: item.source, objectId: item.objectId }
            : null;
        if (!resolved) throw new Error("Unrecognized museum URL");
        const obj = await fetchMuseumObject(resolved.source, resolved.objectId);
        if (!obj.imageUrl) throw new Error("No public image is available for this object");
        const { imageUrl, title } = obj;
        const stored = await importMediaFromUrls({
          items: [{ url: imageUrl, title }],
          store: mediaStore,
          userId,
        });
        if (!stored.ok) throw new Error(stored.error);
        const artworkId = stored.uploaded[0]?.artworkId;
        if (!artworkId) throw new Error("Import produced no artwork");

        let artistId: string | null = null;
        await rollbackOnError(userId, artworkId, async () => {
          if (input.linkArtist && obj.artist) {
            artistId = (await findOrCreateArtistByName(userId, obj.artist)).id;
          }
          await applyDetails(userId, artworkId, {
            title,
            artistId,
            artist: obj.artistName,
            year: obj.year,
            medium: obj.medium,
            dimensions: obj.dimensions,
            description: obj.description,
            artworkType: guessArtworkType(obj.medium),
            // The importer recorded the image URL; the object page is richer.
            sourceUrl: obj.sourceUrl,
            customFields: obj.credit ? [{ label: "Credit", value: obj.credit }] : undefined,
          });
        });
        return { ok: true as const, ...resolved, artworkId, title, artistId };
      };

      // One at a time: the museum APIs rate-limit bursts.
      const results = await mapWithConcurrency(input.items, 1, async (item) => {
        try {
          return await importOne(item);
        } catch (error) {
          const ref = item.url ?? `${item.source}:${item.objectId}`;
          return { ok: false as const, ref, error: errorMessage(error) };
        }
      });
      warmImages(
        userId,
        results.flatMap((r) => (r.ok ? [r.artworkId] : [])),
      );
      return { results };
    }),

  setCustomFields: protectedProcedure
    .meta({
      mcp: {
        name: "set_artwork_custom_fields",
        title: "Set artwork custom fields",
        description:
          "Replace an artwork's custom label/value rows (e.g. Collection → MoMA). Order follows the array. Pass an empty array to clear them.",
      },
    })
    .input(
      z.object({
        artworkId: z.string().min(1),
        fields: z.array(customFieldSchema),
      }),
    )
    .mutation(({ ctx, input }) =>
      replaceCustomFields(ctx.session.user.id, input.artworkId, input.fields),
    ),
});
