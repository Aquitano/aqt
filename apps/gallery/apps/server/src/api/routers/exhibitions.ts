import { db } from "@aqt/gallery-db";
import { museumStat } from "@aqt/gallery-db/schema/analytics";
import {
  type ExhibitionKind,
  exhibition,
  exhibitionKinds,
  placement,
  room,
} from "@aqt/gallery-db/schema/exhibition";
import { artist, artwork } from "@aqt/gallery-db/schema/gallery";
import { themeSchema } from "@aqt/gallery-db/schema/theme";
import { TRPCError } from "@trpc/server";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { deleteExhibitionCacheFiles, deleteOgCard } from "../../media/delete-files";
import { coverImage } from "../../media/public-image";
import { mediaStore } from "../../media/store";
import { protectedProcedure, publicProcedure, router } from "../index";
import { hasValues, publicImageUrl, slugify, uniqueSlug, visibleToUser } from "./gallery-helpers";
import { runLint } from "./lint";

const MAX_ROOM_ARTWORKS = 200;

/** Personal collections never surface publicly, whatever their publish flag says. */
const publiclyVisible = and(eq(exhibition.isPublished, true), ne(exhibition.kind, "personal"));

function coverUrl(...args: Parameters<typeof coverImage>) {
  const cover = coverImage(...args);
  return cover && publicImageUrl(cover.entity, cover.id, cover.variant);
}

/** Works that are unpublished or deleted 404 on the public-image route. */
function isLive(a: { isPublished: boolean; deletedAt: Date | null }) {
  return a.isPublished && !a.deletedAt;
}

const publicArtistColumns = {
  id: true,
  slug: true,
  name: true,
  birthYear: true,
  deathYear: true,
  nationality: true,
} as const;

function findRender(where: SQL | undefined) {
  return db.query.exhibition.findFirst({
    where,
    columns: {
      id: true,
      slug: true,
      kind: true,
      name: true,
      tagline: true,
      description: true,
      theme: true,
      isPublished: true,
      createdBy: true,
    },
    with: {
      artist: { columns: { ...publicArtistColumns, bio: true } },
      rooms: {
        columns: { id: true, name: true, description: true, layout: true },
        orderBy: asc(room.sortOrder),
        with: {
          placements: {
            columns: { position: true, wall: true, wallOffset: true, scale: true, note: true },
            orderBy: asc(placement.position),
            with: {
              artwork: {
                columns: {
                  id: true,
                  title: true,
                  artist: true,
                  year: true,
                  medium: true,
                  dimensions: true,
                  imageUrl: true,
                  imageWidth: true,
                  imageHeight: true,
                  isPublished: true,
                  deletedAt: true,
                  userId: true,
                },
                with: {
                  linkedArtist: { columns: publicArtistColumns },
                  primaryAsset: { columns: { width: true, height: true } },
                },
              },
            },
          },
        },
      },
    },
  });
}

type RenderRow = NonNullable<Awaited<ReturnType<typeof findRender>>>;
type RenderArtwork = RenderRow["rooms"][number]["placements"][number]["artwork"];

/** Public artwork payload for the 3D renderer. Personal-archive fields
 * (rating, review…) stay private, and the prose is lazy-fetched per artwork via
 * `artworkDetail` so the payload stays small. Uploaded artworks (no external
 * imageUrl) fall back to their primary asset for image presence and size. */
function toPublicArtwork(a: RenderArtwork) {
  const hasImage = Boolean(a.imageUrl || a.primaryAsset);
  return {
    id: a.id,
    title: a.title,
    artistName: a.linkedArtist?.name ?? a.artist,
    artist: a.linkedArtist,
    year: a.year,
    medium: a.medium,
    dimensions: a.dimensions,
    imageUrl: hasImage ? publicImageUrl("artwork", a.id, "full") : null,
    midUrl: hasImage ? publicImageUrl("artwork", a.id, "mid") : null,
    thumbnailUrl: hasImage ? publicImageUrl("artwork", a.id, "thumb") : null,
    imageWidth: a.imageWidth ?? a.primaryAsset?.width ?? null,
    imageHeight: a.imageHeight ?? a.primaryAsset?.height ?? null,
  };
}

/** The renderer payload for one exhibition: rooms in order, each with its
 * ordered hang. Shared by `bySlug` and the journal's private exhibit view. */
export async function loadExhibitionRender(where: SQL | undefined, viewerId: string | undefined) {
  const found = await findRender(where);
  if (!found) return null;
  const { createdBy, ...e } = found;
  const isOwner = Boolean(viewerId && createdBy === viewerId);
  // A personal collection is viewed by its owner only, so it may also hang the
  // owner's unpublished works; everything else renders published works only.
  const isVisible = (a: RenderArtwork) =>
    isLive(a) || (!a.deletedAt && isOwner && e.kind === "personal" && a.userId === viewerId);
  return {
    ...e,
    isOwner,
    rooms: e.rooms.map(({ placements, ...r }) => ({
      ...r,
      artworks: placements
        .filter((p) => isVisible(p.artwork))
        .map(({ artwork: a, note, ...hang }) => ({
          ...toPublicArtwork(a),
          // A hang note is the owner's; visitors never see it.
          placement: { ...hang, note: isOwner ? note : null },
        })),
    })),
  };
}

function uniqueExhibitionSlug(name: string) {
  return uniqueSlug(
    slugify(name) || "exhibition",
    async (slug) => (await db.$count(exhibition, eq(exhibition.slug, slug))) > 0,
  );
}

async function requireOwnExhibition(exhibitionId: string, userId: string) {
  const e = await db.query.exhibition.findFirst({
    where: and(eq(exhibition.id, exhibitionId), eq(exhibition.createdBy, userId)),
  });
  if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "Exhibition not found" });
  return e;
}

async function requireOwnRoom(roomId: string, userId: string) {
  const found = await db.query.room.findFirst({
    where: eq(room.id, roomId),
    with: { exhibition: true },
  });
  if (found?.exhibition.createdBy !== userId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Room not found" });
  }
  return found;
}

/** Anonymous visit counters as an owner-facing summary. `sum(...)::int` so
 * Postgres returns numbers rather than bigint strings. */
async function loadVisitStats(exhibitionId: string) {
  const total = sql<number>`coalesce(sum(${museumStat.count}), 0)::int`;
  const own = and(eq(museumStat.entityKind, "exhibition"), eq(museumStat.entityId, exhibitionId));
  const [totals, topArtworks] = await Promise.all([
    db
      .select({ metric: museumStat.metric, total })
      .from(museumStat)
      .where(own)
      .groupBy(museumStat.metric),
    db
      .select({
        id: museumStat.artworkId,
        title: artwork.title,
        artistName: artwork.artist,
        count: total,
      })
      .from(museumStat)
      .innerJoin(artwork, eq(artwork.id, museumStat.artworkId))
      .where(and(own, eq(museumStat.metric, "inspect_open")))
      .groupBy(museumStat.artworkId, artwork.title, artwork.artist)
      .orderBy(desc(total))
      .limit(3),
  ]);
  const byMetric = new Map(totals.map((row) => [row.metric, row.total]));
  return {
    pageViews: byMetric.get("page_view") ?? 0,
    sessionsEntered: byMetric.get("session_entered") ?? 0,
    toursCompleted: byMetric.get("tour_completed") ?? 0,
    topArtworks,
  };
}

/** After a room-level edit: resurface the exhibition in the studio list (sorted
 * by updatedAt) and drop its share card, which bakes in room and work counts. */
async function markEdited(exhibitionId: string) {
  await db.update(exhibition).set({ updatedAt: new Date() }).where(eq(exhibition.id, exhibitionId));
  await deleteOgCard(mediaStore, exhibitionId);
}

/** Publication is coupled to being hung: an own artwork is auto-published when
 * hung in a public exhibition and must stop being published once it hangs in
 * none, or its image stays anonymously fetchable forever. Only the caller's own
 * rows are touched, so an artwork another user still hangs keeps serving.
 *
 * One statement, so a concurrent hang can't slip between the check and the write. */
async function unpublishOrphanedArtworks(userId: string, candidateIds: string[]) {
  await db
    .update(artwork)
    .set({ isPublished: false })
    .where(
      and(
        inArray(artwork.id, candidateIds),
        eq(artwork.userId, userId),
        sql`not exists (
          select 1 from ${placement}
          inner join ${room} on ${room.id} = ${placement.roomId}
          inner join ${exhibition} on ${exhibition.id} = ${room.exhibitionId}
          where ${placement.artworkId} = ${artwork.id}
          and ${exhibition.kind} <> 'personal'
        )`,
      ),
    );
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Make `hang` the room's exact contents, in order. A work that already hangs
 * there keeps its curated wall, offset and scale, and its note unless a new one
 * is given. */
export async function writeHang(
  tx: Transaction,
  roomId: string,
  hang: { artworkId: string; note?: string }[],
) {
  await tx.delete(placement).where(
    and(
      eq(placement.roomId, roomId),
      notInArray(
        placement.artworkId,
        hang.map((h) => h.artworkId),
      ),
    ),
  );
  if (hang.length === 0) return;
  await tx
    .insert(placement)
    .values(hang.map((h, position) => ({ ...h, roomId, position })))
    .onConflictDoUpdate({
      target: [placement.roomId, placement.artworkId],
      set: {
        position: sql`excluded.position`,
        note: sql`coalesce(excluded.note, ${placement.note})`,
      },
    });
}

/** Hang artworks in a room: `replace` makes the given order the whole room,
 * `append` adds to what hangs there. Callers may hang their own works, which
 * auto-publishes them unless the exhibition is personal, or any already
 * published work; other ids are ignored. */
async function hangArtworks(
  userId: string,
  { roomId, artworkIds }: { roomId: string; artworkIds: string[] },
  mode: "replace" | "append",
) {
  const { exhibition: owner } = await requireOwnRoom(roomId, userId);
  const visible = await db
    .select({ id: artwork.id })
    .from(artwork)
    .where(and(inArray(artwork.id, artworkIds), visibleToUser(userId)));
  const visibleIds = new Set(visible.map((a) => a.id));
  const requested = [...new Set(artworkIds)].filter((id) => visibleIds.has(id));

  const { hung, removed } = await db.transaction(async (tx) => {
    // Agents hang in parallel; the lock makes their appends serialize.
    await tx.select({ id: room.id }).from(room).where(eq(room.id, roomId)).for("update");
    const before = await tx
      .select({ artworkId: placement.artworkId })
      .from(placement)
      .where(eq(placement.roomId, roomId))
      .orderBy(asc(placement.position));
    const current = before.map((p) => p.artworkId);
    const hung = mode === "append" ? [...new Set([...current, ...requested])] : requested;
    if (hung.length > MAX_ROOM_ARTWORKS) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `Room is full (max ${MAX_ROOM_ARTWORKS} artworks); remove some first.`,
      });
    }
    // An artwork hangs in at most one room of an exhibition.
    await tx.delete(placement).where(
      and(
        inArray(placement.artworkId, hung),
        inArray(
          placement.roomId,
          tx
            .select({ id: room.id })
            .from(room)
            .where(and(eq(room.exhibitionId, owner.id), ne(room.id, roomId))),
        ),
      ),
    );
    await writeHang(
      tx,
      roomId,
      hung.map((artworkId) => ({ artworkId })),
    );
    if (owner.kind !== "personal") {
      await tx
        .update(artwork)
        .set({ isPublished: true })
        .where(and(inArray(artwork.id, requested), eq(artwork.userId, userId)));
    }
    if (owner.coverArtworkId && !hung.includes(owner.coverArtworkId)) {
      const [stillHung] = await tx
        .select({ id: placement.artworkId })
        .from(placement)
        .innerJoin(room, eq(room.id, placement.roomId))
        .where(and(eq(room.exhibitionId, owner.id), eq(placement.artworkId, owner.coverArtworkId)))
        .limit(1);
      if (!stillHung) {
        await tx
          .update(exhibition)
          .set({ coverArtworkId: null })
          .where(eq(exhibition.id, owner.id));
      }
    }
    return { hung, removed: current.filter((id) => !hung.includes(id)) };
  });
  await unpublishOrphanedArtworks(userId, removed);
  await markEdited(owner.id);
  return { ok: true, artworkIds: hung };
}

/** One artwork's curated 3D placement on a wall, plus the owner's note. Each
 * field is an optional partial patch: absent leaves it untouched, an explicit
 * null clears it back to the procedural auto-layout. */
const placementDetailSchema = z.object({
  artworkId: z.string().min(1),
  wall: z.enum(["north", "south", "east", "west"]).nullable().optional(),
  wallOffset: z.number().min(0).max(1).nullable().optional(),
  scale: z.number().min(0.1).max(5).nullable().optional(),
  note: z
    .string()
    .max(1_000)
    .nullable()
    .optional()
    .describe("A private curator note on this hang; never shown to visitors."),
});

/** Explicit room dimensions (meters). Used as-is by the 3D layout engine in
 * place of its procedural sizing. Shared by createRoom and updateRoom. */
const roomLayoutSchema = z.object({
  width: z.number().positive().max(200).optional(),
  depth: z.number().positive().max(200).optional(),
  height: z.number().positive().max(50).optional(),
});

/** The kinds a curator picks from. `personal` is the journal's private
 * collection and is created there, never through this router. */
const curatedKindSchema = z.enum(
  exhibitionKinds.filter(
    (kind): kind is Exclude<ExhibitionKind, "personal"> => kind !== "personal",
  ),
);

const exhibitionUpdateSchema = z.object({
  exhibitionId: z.string().min(1),
  name: z.string().min(1).max(120).optional(),
  tagline: z.string().max(200).nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  theme: themeSchema.nullable().optional(),
  coverArtworkId: z.string().min(1).nullable().optional(),
  isPublished: z.boolean().optional(),
  kind: curatedKindSchema.optional(),
});

/** Shared by the `update` and `publish` mutations so both go through the same
 * ownership, cover-membership and personal-collection guards. */
async function updateExhibition(
  userId: string,
  { exhibitionId, ...patch }: z.infer<typeof exhibitionUpdateSchema>,
) {
  const existing = await requireOwnExhibition(exhibitionId, userId);
  if (patch.coverArtworkId) {
    const [member] = await db
      .select({ id: placement.artworkId })
      .from(placement)
      .innerJoin(room, eq(room.id, placement.roomId))
      .where(
        and(eq(room.exhibitionId, exhibitionId), eq(placement.artworkId, patch.coverArtworkId)),
      )
      .limit(1);
    if (!member) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Cover artwork must be hung in this exhibition",
      });
    }
  }
  // A personal collection may hang the owner's unpublished works, so it
  // can never go public as-is; change its kind first.
  if (patch.isPublished && (patch.kind ?? existing.kind) === "personal") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "A personal collection cannot be published",
    });
  }
  if (!hasValues(patch)) return existing;
  const [updated] = await db
    .update(exhibition)
    .set(patch)
    .where(eq(exhibition.id, exhibitionId))
    .returning();
  // The share card bakes in name, tagline, theme, cover and publish state.
  await deleteOgCard(mediaStore, exhibitionId);
  return updated;
}

/** Create an unpublished exhibition with one "main" room named after it, so a
 * single-room gallery needs no further setup. */
export async function createExhibition(
  userId: string,
  input: Pick<typeof exhibition.$inferInsert, "name" | "tagline" | "description" | "kind">,
) {
  const id = crypto.randomUUID();
  const roomId = crypto.randomUUID();
  const slug = await uniqueExhibitionSlug(input.name);
  await db.transaction(async (tx) => {
    await tx.insert(exhibition).values({ ...input, id, slug, createdBy: userId });
    await tx.insert(room).values({ id: roomId, exhibitionId: id, slug: "main", name: input.name });
  });
  return { id, slug, roomId };
}

export const exhibitionsRouter = router({
  /** Published exhibitions with room counts, names and a resolved cover.
   * Personal collections never appear. */
  lobby: publicProcedure.query(async () => {
    const exhibitions = await db.query.exhibition.findMany({
      where: publiclyVisible,
      orderBy: asc(exhibition.sortOrder),
      with: {
        cover: { columns: { isPublished: true, deletedAt: true } },
        rooms: {
          columns: { name: true },
          orderBy: asc(room.sortOrder),
          with: {
            placements: {
              columns: { artworkId: true },
              orderBy: asc(placement.position),
              with: { artwork: { columns: { isPublished: true, deletedAt: true } } },
            },
          },
        },
      },
    });
    return {
      exhibitions: exhibitions.map((e) => {
        const hung = e.rooms.flatMap((r) => r.placements);
        const coverArtworkId = e.cover && isLive(e.cover) ? e.coverArtworkId : null;
        return {
          id: e.id,
          slug: e.slug,
          kind: e.kind,
          name: e.name,
          tagline: e.tagline,
          description: e.description,
          coverImageUrl: coverUrl(
            { ...e, coverArtworkId },
            hung.find((p) => isLive(p.artwork))?.artworkId,
          ),
          theme: e.theme,
          roomCount: e.rooms.length,
          roomNames: e.rooms.map((r) => r.name),
          artworkCount: hung.length,
        };
      }),
    };
  }),

  /** Full payload to render an exhibition in 3D. Owners can also preview
   * their own drafts; a personal collection resolves for its owner only. */
  bySlug: publicProcedure.input(z.object({ slug: z.string().min(1) })).query(({ ctx, input }) => {
    const viewerId = ctx.session?.user.id;
    return loadExhibitionRender(
      and(
        eq(exhibition.slug, input.slug),
        viewerId ? or(publiclyVisible, eq(exhibition.createdBy, viewerId)) : publiclyVisible,
      ),
      viewerId,
    );
  }),

  /** Published-only fields for the meta tags on the public walk routes, on its
   * own query key so it never seeds, or is seeded by, the render payload. */
  shareMeta: publicProcedure
    .input(z.object({ slug: z.string().min(1) }))
    .query(async ({ input }) => {
      const e = await db.query.exhibition.findFirst({
        columns: { id: true, name: true, tagline: true, description: true },
        where: and(eq(exhibition.slug, input.slug), publiclyVisible),
      });
      return e ?? null;
    }),

  /** The prose for one inspected artwork. Published-only, matching what the
   * renderer ever hangs, so no private draft text leaks through this route. */
  artworkDetail: publicProcedure
    .input(z.object({ artworkId: z.string().min(1) }))
    .query(async ({ input }) => {
      const [row] = await db
        .select({
          id: artwork.id,
          description: artwork.description,
          story: artwork.story,
          funFacts: artwork.funFacts,
          artistBio: artist.bio,
        })
        .from(artwork)
        .leftJoin(artist, eq(artist.id, artwork.artistId))
        .where(
          and(
            eq(artwork.id, input.artworkId),
            eq(artwork.isPublished, true),
            isNull(artwork.deletedAt),
          ),
        )
        .limit(1);
      return row ? { ...row, funFacts: row.funFacts ?? [] } : null;
    }),

  /** The signed-in user's own exhibitions with their rooms and placements,
   * most recently edited first. */
  mine: protectedProcedure
    .meta({
      mcp: {
        name: "list_exhibitions",
        title: "List exhibitions",
        description:
          "List the user's exhibitions (including drafts), each with its ordered rooms and every room's ordered placements (artworkId, wall, wallOffset, scale, note) and publish state. Entries of kind \"personal\" are the user's private journal collections.",
        readOnly: true,
      },
    })
    .query(async ({ ctx }) => {
      const exhibitions = await db.query.exhibition.findMany({
        columns: { createdBy: false, sortOrder: false },
        where: eq(exhibition.createdBy, ctx.session.user.id),
        orderBy: desc(exhibition.updatedAt),
        with: {
          rooms: {
            columns: { exhibitionId: false, createdAt: false, updatedAt: false },
            orderBy: asc(room.sortOrder),
            with: {
              placements: {
                columns: { roomId: false, createdAt: false },
                orderBy: asc(placement.position),
              },
            },
          },
        },
      });
      return exhibitions.map((e) => ({
        ...e,
        coverImageUrl: coverUrl(e, e.rooms.flatMap((r) => r.placements)[0]?.artworkId),
      }));
    }),

  /** Anonymous visit stats for an exhibition the caller owns. */
  stats: protectedProcedure
    .input(z.object({ exhibitionId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await requireOwnExhibition(input.exhibitionId, ctx.session.user.id);
      return loadVisitStats(input.exhibitionId);
    }),

  create: protectedProcedure
    .meta({
      mcp: {
        name: "create_exhibition",
        title: "Create exhibition",
        description:
          "Create a new (unpublished) exhibition owned by the user, with one default room named after it. Returns { id, slug, roomId } — hang artworks into roomId with add_artworks_to_room; add_room only when you want more rooms. kind is the lobby label (default custom).",
      },
    })
    .input(
      z.object({
        name: z.string().min(1).max(120),
        tagline: z.string().max(200).nullable().optional(),
        description: z.string().max(2000).nullable().optional(),
        kind: curatedKindSchema.default("custom"),
      }),
    )
    .mutation(({ ctx, input }) => createExhibition(ctx.session.user.id, input)),

  update: protectedProcedure
    .meta({
      mcp: {
        name: "update_exhibition",
        title: "Update exhibition",
        description:
          "Update an exhibition's name, tagline, description, kind (lobby label), 3D theme, and/or cover artwork. The cover must already be hung in one of its rooms. See gallery://guide for theme fields.",
        idempotent: true,
      },
    })
    .input(exhibitionUpdateSchema)
    .mutation(({ ctx, input }) => updateExhibition(ctx.session.user.id, input)),

  publish: protectedProcedure
    .meta({
      mcp: {
        name: "publish_exhibition",
        title: "Publish / unpublish exhibition",
        description:
          "Set whether an exhibition is publicly visible in the 3D lobby. Publish only when the user is happy with it.",
        idempotent: true,
      },
    })
    .input(z.object({ exhibitionId: z.string().min(1), publish: z.boolean() }))
    .mutation(({ ctx, input }) =>
      updateExhibition(ctx.session.user.id, {
        exhibitionId: input.exhibitionId,
        isPublished: input.publish,
      }),
    ),

  delete: protectedProcedure
    .meta({
      mcp: {
        name: "delete_exhibition",
        title: "Delete exhibition",
        description:
          "Permanently delete an exhibition and all its rooms. The member artworks themselves are kept in the archive.",
        destructive: true,
        idempotent: true,
      },
    })
    .input(z.object({ exhibitionId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      await requireOwnExhibition(input.exhibitionId, userId);
      const hung = await db
        .select({ artworkId: placement.artworkId })
        .from(placement)
        .innerJoin(room, eq(room.id, placement.roomId))
        .where(eq(room.exhibitionId, input.exhibitionId));
      await db.delete(exhibition).where(eq(exhibition.id, input.exhibitionId));
      await deleteExhibitionCacheFiles(mediaStore, input.exhibitionId);
      // Placements cascade-deleted with the rooms may now hang nowhere.
      await unpublishOrphanedArtworks(
        userId,
        hung.map((p) => p.artworkId),
      );
      return { ok: true };
    }),

  createRoom: protectedProcedure
    .meta({
      mcp: {
        name: "add_room",
        title: "Add room to exhibition",
        description:
          "Add a room to an exhibition, appended after the existing rooms (create_exhibition already made the first one). Returns the new room, including its id — use that id to hang artworks with add_artworks_to_room / set_room_artworks. Optionally pass layout (width/depth/height in meters) to size the hall explicitly; omit it to let the layout engine size the room from its artworks (sensible ranges: width ~13-24, depth ~12-30, height ~5-8).",
      },
    })
    .input(
      z.object({
        exhibitionId: z.string().min(1),
        name: z.string().min(1).max(120),
        description: z.string().max(2000).nullable().optional(),
        layout: roomLayoutSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { exhibitionId } = input;
      await requireOwnExhibition(exhibitionId, ctx.session.user.id);
      const inExhibition = eq(room.exhibitionId, exhibitionId);
      const slug = await uniqueSlug(
        slugify(input.name) || "exhibition",
        async (candidate) =>
          (await db.$count(room, and(inExhibition, eq(room.slug, candidate)))) > 0,
      );
      const [created] = await db.transaction(async (tx) => {
        // Agents add rooms in parallel; the lock keeps their sort orders distinct.
        await tx
          .select({ id: exhibition.id })
          .from(exhibition)
          .where(eq(exhibition.id, exhibitionId))
          .for("update");
        return tx
          .insert(room)
          .values({
            ...input,
            id: crypto.randomUUID(),
            slug,
            sortOrder: sql`(select coalesce(max(${room.sortOrder}) + 1, 0) from ${room} where ${inExhibition})`,
          })
          .returning();
      });
      await markEdited(exhibitionId);
      return created;
    }),

  updateRoom: protectedProcedure
    .meta({
      mcp: {
        name: "update_room",
        title: "Update room",
        description:
          "Update a room's name, description, and/or layout. Pass layout (width/depth/height in meters) to size the hall explicitly, or layout: null to revert to procedural sizing.",
        idempotent: true,
      },
    })
    .input(
      z.object({
        roomId: z.string().min(1),
        name: z.string().min(1).max(120).optional(),
        description: z.string().max(2000).nullable().optional(),
        layout: roomLayoutSchema.nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input: { roomId, ...patch } }) => {
      const { exhibition: owner, ...existing } = await requireOwnRoom(roomId, ctx.session.user.id);
      if (!hasValues(patch)) return existing;
      const [updated] = await db.update(room).set(patch).where(eq(room.id, roomId)).returning();
      await markEdited(owner.id);
      return updated;
    }),

  deleteRoom: protectedProcedure
    .meta({
      mcp: {
        name: "delete_room",
        title: "Delete room",
        description:
          "Delete a room from its exhibition. The artworks hung in it are kept in the archive.",
        destructive: true,
        idempotent: true,
      },
    })
    .input(z.object({ roomId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { exhibition: owner } = await requireOwnRoom(input.roomId, userId);
      const hung = await db
        .select({ artworkId: placement.artworkId })
        .from(placement)
        .where(eq(placement.roomId, input.roomId));
      await db.delete(room).where(eq(room.id, input.roomId));
      await markEdited(owner.id);
      // Placements cascade-deleted with the room may now hang nowhere.
      await unpublishOrphanedArtworks(
        userId,
        hung.map((p) => p.artworkId),
      );
      return { ok: true };
    }),

  reorderRooms: protectedProcedure
    .meta({
      mcp: {
        name: "reorder_rooms",
        title: "Reorder exhibition rooms",
        description:
          "Reorder an exhibition's rooms to match this list. Rooms you omit keep their relative order after the listed ones; ids not belonging to the exhibition are ignored.",
        idempotent: true,
      },
    })
    .input(
      z.object({
        exhibitionId: z.string().min(1),
        roomIds: z.array(z.string().min(1)).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireOwnExhibition(input.exhibitionId, ctx.session.user.id);
      const owned = await db
        .select({ id: room.id })
        .from(room)
        .where(eq(room.exhibitionId, input.exhibitionId))
        .orderBy(asc(room.sortOrder));
      const ownedIds = owned.map((r) => r.id);
      const ordered = [
        ...new Set([...input.roomIds.filter((id) => ownedIds.includes(id)), ...ownedIds]),
      ];
      await db
        .update(room)
        .set({ sortOrder: sql`array_position(${sql.param(ordered)}::text[], ${room.id}) - 1` })
        .where(eq(room.exhibitionId, input.exhibitionId));
      await markEdited(input.exhibitionId);
      return { ok: true, roomIds: ordered };
    }),

  setRoomArtworks: protectedProcedure
    .meta({
      mcp: {
        name: "set_room_artworks",
        title: "Set / reorder room artworks",
        description:
          "Replace a room's full set of artworks with this exact ordered list (use to reorder or remove). Own artworks are auto-published.",
        idempotent: true,
      },
    })
    .input(
      z.object({
        roomId: z.string().min(1),
        artworkIds: z.array(z.string().min(1)).max(MAX_ROOM_ARTWORKS),
      }),
    )
    .mutation(({ ctx, input }) => hangArtworks(ctx.session.user.id, input, "replace")),

  appendRoomArtworks: protectedProcedure
    .meta({
      mcp: {
        name: "add_artworks_to_room",
        title: "Add artworks to a room",
        description:
          "Append artworks (by id) to a room, keeping the existing order and skipping duplicates. This auto-publishes the added artworks so they can appear in the 3D walk. The exhibition's own draft/published state is independent — use publish_exhibition to make it public.",
      },
    })
    .input(
      z.object({
        roomId: z.string().min(1),
        artworkIds: z.array(z.string().min(1)).min(1).max(MAX_ROOM_ARTWORKS),
      }),
    )
    .mutation(({ ctx, input }) => hangArtworks(ctx.session.user.id, input, "append")),

  /** Ids that don't hang in the room are ignored; the result names the works
   * that were patched. */
  setRoomPlacements: protectedProcedure
    .meta({
      mcp: {
        name: "set_room_placements",
        title: "Curate room 3D placement",
        description:
          "Set how a room's artworks hang in 3D: per artwork, choose a wall (north/south/east/west), a normalized 0–1 offset along that wall (0 = start, 1 = end), a display scale (1 = natural size), and optionally a private note. Only artworks already hung in the room are affected. Each field is a partial patch — omit to leave it, pass null to clear it back to the automatic layout. Hang order still comes from set_room_artworks.",
        idempotent: true,
      },
    })
    .input(
      z.object({
        roomId: z.string().min(1),
        placements: z.array(placementDetailSchema).min(1).max(MAX_ROOM_ARTWORKS),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { exhibition: owner } = await requireOwnRoom(input.roomId, ctx.session.user.id);
      const patched = await Promise.all(
        input.placements.map(async ({ artworkId, ...patch }) =>
          hasValues(patch)
            ? db
                .update(placement)
                .set(patch)
                .where(and(eq(placement.roomId, input.roomId), eq(placement.artworkId, artworkId)))
                .returning({ artworkId: placement.artworkId })
            : [],
        ),
      );
      await markEdited(owner.id);
      return { ok: true, artworkIds: patched.flat().map((p) => p.artworkId) };
    }),

  lint: protectedProcedure
    .meta({
      mcp: {
        name: "lint_exhibition",
        title: "Lint an exhibition before publishing",
        description:
          "Validate an exhibition and report problems that would degrade the 3D render. Returns { ok, errorCount, warningCount, infoCount, findings[] }: errors are works that won't appear at all (deleted/unpublished/removed) or an exhibition with nothing displayable; warnings cover missing images, unparseable/absent real-world dimensions (the 3D size then guesses from image aspect), missing wall-label stories, empty rooms in a multi-room exhibition, and over-packed curated walls that would overlap; info flags works with no artist attribution. Each finding carries a roomId/roomName where relevant. ok is true when there are no errors. Run this before publish_exhibition.",
        readOnly: true,
      },
    })
    .input(z.object({ exhibitionId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await requireOwnExhibition(input.exhibitionId, ctx.session.user.id);
      const rooms = await db.query.room.findMany({
        columns: { id: true, name: true, layout: true },
        where: eq(room.exhibitionId, input.exhibitionId),
        orderBy: asc(room.sortOrder),
        with: {
          placements: {
            columns: { wall: true, wallOffset: true, scale: true },
            orderBy: asc(placement.position),
            // Unfiltered: the linter reports hung works the renderer would drop.
            with: { artwork: { with: { primaryAsset: true } } },
          },
        },
      });
      return runLint(rooms);
    }),
});
