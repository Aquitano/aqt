import { db } from "@aqt/gallery-db";
import { exhibition, placement, room } from "@aqt/gallery-db/schema/exhibition";
import { artwork, visit, visitArtwork } from "@aqt/gallery-db/schema/gallery";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import { protectedProcedure, router } from "../index";
import { createExhibition, loadExhibitionRender, writeHang } from "./exhibitions";
import { publicImageUrl } from "./gallery-helpers";

const optionalText = z.string().max(2_000).nullable().optional();
const dateString = z.string().refine((value) => !Number.isNaN(new Date(value).getTime()), {
  message: "Use an ISO date such as 2026-07-15",
});

const visitFields = z.object({
  title: z.string().min(1).max(160),
  venueName: z.string().max(160).nullable().optional(),
  city: z.string().max(120).nullable().optional(),
  country: z.string().max(120).nullable().optional(),
  address: z.string().max(300).nullable().optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  startedAt: dateString.optional(),
  endedAt: dateString.nullable().optional(),
  notes: optionalText,
  isPublic: z.boolean().optional(),
});

async function assertOwnedArtworkIds(userId: string, artworkIds: string[]) {
  const uniqueIds = [...new Set(artworkIds)];
  if (uniqueIds.length === 0) return uniqueIds;
  const rows = await db
    .select({ id: artwork.id })
    .from(artwork)
    .where(
      and(inArray(artwork.id, uniqueIds), eq(artwork.userId, userId), isNull(artwork.deletedAt)),
    );
  if (rows.length !== uniqueIds.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Every artwork must belong to your active archive",
    });
  }
  return uniqueIds;
}

function placeLabel(entry: typeof visit.$inferSelect) {
  return [entry.venueName, entry.city, entry.country].filter(Boolean).join(", ");
}

/** A journal collection is an exhibition of kind "personal": private to its
 * owner, never published, with the owner's notes on each hang in its "main"
 * room. */
function isPersonalCollection(userId: string, collectionId: string) {
  return and(
    eq(exhibition.id, collectionId),
    eq(exhibition.createdBy, userId),
    eq(exhibition.kind, "personal"),
  );
}

export const journalRouter = router({
  overview: protectedProcedure.query(async ({ ctx }) => {
    const rows = await db.query.visit.findMany({
      where: eq(visit.userId, ctx.session.user.id),
      orderBy: desc(visit.startedAt),
      with: {
        artworks: {
          orderBy: asc(visitArtwork.position),
          with: {
            artwork: {
              columns: {
                id: true,
                title: true,
                artist: true,
                imageUrl: true,
                thumbnailUrl: true,
                primaryAssetId: true,
                deletedAt: true,
              },
            },
          },
        },
      },
    });
    const visits = rows.map(({ artworks, ...entry }) => ({
      ...entry,
      placeLabel: placeLabel(entry),
      artworks: artworks
        .filter((member) => !member.artwork.deletedAt)
        .map(({ artwork: { id, title, artist, imageUrl, thumbnailUrl, primaryAssetId } }) => ({
          id,
          title,
          artist,
          thumbnailUrl:
            primaryAssetId || imageUrl || thumbnailUrl
              ? publicImageUrl("artwork", id, "thumb")
              : null,
        })),
    }));

    const works = visits.flatMap((entry) => entry.artworks);
    const distinct = (artworks: typeof works) => new Set(artworks.map((work) => work.id)).size;
    // Visits are newest first, so places come out by most recent visit.
    const byPlace = Map.groupBy(
      visits.filter((entry) => entry.placeLabel),
      (entry) => entry.placeLabel,
    );
    const byArtist = Map.groupBy(
      works.filter((work) => work.artist),
      (work) => work.artist ?? "",
    );
    return {
      visits,
      places: [...byPlace].map(([label, entries]) => ({
        label,
        visitCount: entries.length,
        artworkCount: distinct(entries.flatMap((entry) => entry.artworks)),
      })),
      artists: [...byArtist]
        .map(([name, encounters]) => ({ name, artworkCount: encounters.length }))
        .sort((a, b) => b.artworkCount - a.artworkCount || a.name.localeCompare(b.name))
        .slice(0, 12),
      artworkCount: distinct(works),
    };
  }),
  visits: router({
    create: protectedProcedure.input(visitFields).mutation(async ({ ctx, input }) => {
      const [created] = await db
        .insert(visit)
        .values({
          ...input,
          id: crypto.randomUUID(),
          userId: ctx.session.user.id,
          startedAt: input.startedAt ? new Date(input.startedAt) : new Date(),
          endedAt: input.endedAt ? new Date(input.endedAt) : null,
        })
        .returning();
      return created;
    }),
    setArtworks: protectedProcedure
      .input(
        z.object({
          visitId: z.string().min(1),
          artworkIds: z.array(z.string().min(1)).max(500),
        }),
      )
      .mutation(async ({ ctx, input: { visitId, ...input } }) => {
        const userId = ctx.session.user.id;
        if ((await db.$count(visit, and(eq(visit.id, visitId), eq(visit.userId, userId)))) === 0) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Visit not found" });
        }
        const artworkIds = await assertOwnedArtworkIds(userId, input.artworkIds);
        await db.transaction(async (tx) => {
          await tx.delete(visitArtwork).where(eq(visitArtwork.visitId, visitId));
          if (artworkIds.length === 0) return;
          await tx
            .insert(visitArtwork)
            .values(artworkIds.map((artworkId, position) => ({ visitId, artworkId, position })));
        });
        return { artworkIds };
      }),
  }),
  collections: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const collections = await db.query.exhibition.findMany({
        columns: { id: true, name: true, description: true, coverArtworkId: true },
        where: and(eq(exhibition.createdBy, ctx.session.user.id), eq(exhibition.kind, "personal")),
        orderBy: desc(exhibition.updatedAt),
        with: {
          rooms: {
            columns: {},
            with: {
              placements: {
                columns: { artworkId: true, note: true },
                orderBy: asc(placement.position),
                with: { artwork: { columns: { deletedAt: true } } },
              },
            },
          },
        },
      });
      return collections.map(({ rooms, ...collection }) => {
        const members = rooms
          .flatMap((r) => r.placements)
          .filter((member) => !member.artwork.deletedAt);
        const artworkIds = members.map((member) => member.artworkId);
        const { coverArtworkId } = collection;
        return {
          ...collection,
          artworkIds,
          // `save` refuses a cover outside the collection, such as a deleted work.
          coverArtworkId:
            coverArtworkId && artworkIds.includes(coverArtworkId) ? coverArtworkId : null,
          artworkNotes: Object.fromEntries(
            members.flatMap((member) => (member.note ? [[member.artworkId, member.note]] : [])),
          ) as Record<string, string>,
        };
      });
    }),
    /** The renderer payload for a private collection, in the same shape as
     * `exhibitions.bySlug` so the 2D/3D exhibit views are shared. */
    exhibit: protectedProcedure
      .input(z.object({ collectionId: z.string().min(1) }))
      .query(({ ctx, input }) => {
        const userId = ctx.session.user.id;
        return loadExhibitionRender(isPersonalCollection(userId, input.collectionId), userId);
      }),
    create: protectedProcedure
      .input(z.object({ name: z.string().min(1).max(120), description: optionalText }))
      .mutation(({ ctx, input }) =>
        createExhibition(ctx.session.user.id, { ...input, kind: "personal" }),
      ),
    save: protectedProcedure
      .input(
        z.object({
          collectionId: z.string().min(1),
          name: z.string().min(1).max(120),
          description: optionalText,
          artworkIds: z.array(z.string().min(1)).max(500),
          notes: z.record(z.string().min(1), z.string().max(1_000)).default({}),
          coverArtworkId: z.string().min(1).nullable(),
        }),
      )
      .mutation(async ({ ctx, input: { collectionId, name, description, ...input } }) => {
        const userId = ctx.session.user.id;
        const collection = await db.query.exhibition.findFirst({
          columns: { id: true },
          where: isPersonalCollection(userId, collectionId),
          with: { rooms: { columns: { id: true }, where: eq(room.slug, "main") } },
        });
        const mainRoom = collection?.rooms[0];
        if (!mainRoom) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Collection not found" });
        }
        const artworkIds = await assertOwnedArtworkIds(userId, input.artworkIds);
        const { coverArtworkId } = input;
        if (coverArtworkId && !artworkIds.includes(coverArtworkId)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "The cover artwork must belong to this collection",
          });
        }
        await db.transaction(async (tx) => {
          await writeHang(
            tx,
            mainRoom.id,
            artworkIds.map((artworkId) => ({ artworkId, note: input.notes[artworkId] ?? "" })),
          );
          await tx.update(room).set({ name }).where(eq(room.id, mainRoom.id));
          await tx
            .update(exhibition)
            .set({ name, description, coverArtworkId })
            .where(eq(exhibition.id, collectionId));
        });
      }),
  }),
});
