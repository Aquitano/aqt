import { beforeEach, describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";

import { exhibition } from "@aqt/gallery-db/schema/exhibition";
import { artwork } from "@aqt/gallery-db/schema/gallery";

import { addArtworks, callAs, db, publishedArtworkIds } from "../../testing/database";

const ann = callAs("ann");
const bob = callAs("bob");
const visitor = callAs();

/** The hangs of one of Ann's rooms as `list_exhibitions` reports them. */
async function placementsIn(roomId: string) {
  const rooms = (await ann.exhibitions.mine()).flatMap((e) => e.rooms);
  return rooms.find((room) => room.id === roomId)?.placements ?? [];
}

beforeEach(async () => {
  await db.delete(exhibition);
  await db.delete(artwork);
  await addArtworks("ann", "a1", "a2", "a3");
  await addArtworks("bob", "b1");
});

describe("hanging works", () => {
  test("reordering a room keeps the curated placement of the works that stay", async () => {
    const { roomId } = await ann.exhibitions.create({ name: "Show" });
    await ann.exhibitions.setRoomArtworks({ roomId, artworkIds: ["a1", "a2"] });
    const curated = { wall: "east", wallOffset: 0.25, scale: 1.5, note: "Eye level" } as const;
    await ann.exhibitions.setRoomPlacements({
      roomId,
      placements: [
        { artworkId: "a1", wall: "north" },
        { artworkId: "a2", ...curated },
      ],
    });

    await ann.exhibitions.setRoomArtworks({ roomId, artworkIds: ["a3", "a2"] });
    expect(await placementsIn(roomId)).toMatchObject([
      { artworkId: "a3", position: 0, wall: null, note: null },
      { artworkId: "a2", position: 1, ...curated },
    ]);

    await ann.exhibitions.appendRoomArtworks({ roomId, artworkIds: ["a2", "a1"] });
    expect(await placementsIn(roomId)).toMatchObject([
      { artworkId: "a3" },
      { artworkId: "a2", ...curated },
      { artworkId: "a1", position: 2, wall: null },
    ]);
  });

  test("a work hangs in one room of an exhibition at a time", async () => {
    const { id, roomId } = await ann.exhibitions.create({ name: "Show" });
    const annex = await ann.exhibitions.createRoom({ exhibitionId: id, name: "Annex" });
    if (!annex) throw new Error("no room created");
    await ann.exhibitions.setRoomArtworks({ roomId, artworkIds: ["a1", "a2"] });
    await ann.exhibitions.appendRoomArtworks({ roomId: annex.id, artworkIds: ["a1"] });

    expect(await placementsIn(roomId)).toMatchObject([{ artworkId: "a2" }]);
    expect(await placementsIn(annex.id)).toMatchObject([{ artworkId: "a1" }]);
  });

  test("a work is published while it hangs somewhere public, and no longer", async () => {
    const first = await ann.exhibitions.create({ name: "First" });
    const second = await ann.exhibitions.create({ name: "Second" });
    await ann.exhibitions.setRoomArtworks({ roomId: first.roomId, artworkIds: ["a1", "a2"] });
    await ann.exhibitions.setRoomArtworks({ roomId: second.roomId, artworkIds: ["a2"] });
    expect(await publishedArtworkIds()).toEqual(["a1", "a2"]);

    await ann.exhibitions.delete({ exhibitionId: first.id });
    expect(await publishedArtworkIds()).toEqual(["a2"]);
    await ann.exhibitions.setRoomArtworks({ roomId: second.roomId, artworkIds: [] });
    expect(await publishedArtworkIds()).toEqual([]);
  });

  test("someone else's draft can't be hung, nor published by hanging it", async () => {
    const { roomId } = await ann.exhibitions.create({ name: "Show" });
    const { artworkIds } = await ann.exhibitions.setRoomArtworks({
      roomId,
      artworkIds: ["b1", "a1"],
    });
    expect(artworkIds).toEqual(["a1"]);
    expect(await publishedArtworkIds()).toEqual(["a1"]);
  });
});

describe("who sees what", () => {
  test("a draft is its owner's only, and a published hang hides the curator's note", async () => {
    const { id, slug, roomId } = await ann.exhibitions.create({ name: "Show" });
    await ann.exhibitions.setRoomArtworks({ roomId, artworkIds: ["a1"] });
    await ann.exhibitions.setRoomPlacements({
      roomId,
      placements: [{ artworkId: "a1", note: "Ask for a loan" }],
    });
    expect(await visitor.exhibitions.bySlug({ slug })).toBeNull();
    expect(await bob.exhibitions.bySlug({ slug })).toBeNull();
    const own = await ann.exhibitions.bySlug({ slug });
    expect(own?.rooms[0]?.artworks[0]?.placement.note).toBe("Ask for a loan");

    await ann.exhibitions.publish({ exhibitionId: id, publish: true });
    const shown = await visitor.exhibitions.bySlug({ slug });
    expect(shown?.rooms[0]?.artworks[0]).toMatchObject({ id: "a1", placement: { note: null } });
  });

  test("a personal collection stays private, and so do the works in it", async () => {
    const { id, slug } = await ann.journal.collections.create({ name: "Mine" });
    await ann.journal.collections.save({
      collectionId: id,
      name: "Mine",
      artworkIds: ["a1"],
      coverArtworkId: null,
    });
    expect(await publishedArtworkIds()).toEqual([]);
    expect(await visitor.exhibitions.bySlug({ slug })).toBeNull();
    const publish = ann.exhibitions.publish({ exhibitionId: id, publish: true });
    await rejects(publish, /cannot be published/);
  });

  test("a collection still saves after its cover artwork is deleted", async () => {
    const { id: collectionId } = await ann.journal.collections.create({ name: "Mine" });
    const collection = { collectionId, name: "Mine", artworkIds: ["a1", "a2"] };
    await ann.journal.collections.save({ ...collection, coverArtworkId: "a1" });
    await ann.artworks.delete({ artworkId: "a1" });

    const [listed] = await ann.journal.collections.list();
    if (!listed) throw new Error("the collection is gone");
    await ann.journal.collections.save({ ...listed, collectionId, description: "Renamed" });
    expect(await ann.journal.collections.list()).toMatchObject([
      { artworkIds: ["a2"], coverArtworkId: null, description: "Renamed" },
    ]);
  });

  test("only the owner can change an exhibition", async () => {
    const { id: exhibitionId, roomId } = await ann.exhibitions.create({ name: "Show" });
    const attempts = [
      bob.exhibitions.update({ exhibitionId, name: "Bob's" }),
      bob.exhibitions.publish({ exhibitionId, publish: true }),
      bob.exhibitions.delete({ exhibitionId }),
      bob.exhibitions.createRoom({ exhibitionId, name: "Annex" }),
      bob.exhibitions.reorderRooms({ exhibitionId, roomIds: [roomId] }),
      bob.exhibitions.updateRoom({ roomId, name: "Bob's" }),
      bob.exhibitions.deleteRoom({ roomId }),
      bob.exhibitions.setRoomArtworks({ roomId, artworkIds: ["b1"] }),
      bob.exhibitions.appendRoomArtworks({ roomId, artworkIds: ["b1"] }),
      bob.exhibitions.setRoomPlacements({ roomId, placements: [{ artworkId: "b1" }] }),
      bob.exhibitions.stats({ exhibitionId }),
      bob.exhibitions.lint({ exhibitionId }),
    ];
    await Promise.all(attempts.map((attempt) => rejects(attempt, { code: "NOT_FOUND" })));
  });
});
