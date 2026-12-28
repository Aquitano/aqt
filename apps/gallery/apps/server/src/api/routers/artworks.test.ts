import { beforeEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";

import { artwork } from "@aqt/gallery-db/schema/gallery";

import { addArtworks, callAs, db } from "../../testing/database";

const ann = callAs("ann");
const bob = callAs("bob");

beforeEach(async () => {
  await db.delete(artwork);
  await addArtworks("ann", "a1", "a2");
});

test("an update sets what it names, clears nulls and leaves the rest", async () => {
  await ann.artworks.update({ artworkId: "a1", year: "1889", medium: "Oil", seenAt: "2024-05-01" });
  await ann.artworks.update({ artworkId: "a1", title: "Irises", medium: null });
  await ann.artworks.update({ artworkId: "a1" });
  const detail = await ann.artworks.get({ artworkId: "a1" });
  expect(detail?.artwork).toMatchObject({
    title: "Irises",
    year: "1889",
    medium: null,
    seenAt: new Date("2024-05-01"),
  });
});

test("enriching a batch reports each work on its own", async () => {
  await addArtworks("bob", "b1");
  const { results } = await ann.artworks.enrich({
    items: [
      { artworkId: "b1", title: "Taken" },
      {
        artworkId: "a2",
        tagNames: ["Night", "night"],
        customFields: [{ label: "Room", value: "3" }],
      },
    ],
  });
  expect(results.map((result) => result.ok)).toEqual([false, true]);
  const detail = await ann.artworks.get({ artworkId: "a2" });
  expect(detail?.tags).toHaveLength(1);
  expect(detail?.customFields).toMatchObject([{ label: "Room", value: "3" }]);
});

test("a deleted work can be restored until it is purged", async () => {
  await ann.artworks.delete({ artworkId: "a1" });
  expect(await ann.artworks.get({ artworkId: "a1" })).toBeNull();
  await ann.artworks.restore({ artworkId: "a1" });
  expect(await ann.artworks.get({ artworkId: "a1" })).not.toBeNull();
  await ann.artworks.purge({ artworkId: "a1" });
  await rejects(ann.artworks.restore({ artworkId: "a1" }));
  expect(await ann.artworks.list()).toHaveLength(1);
});

test("only the owner can read or change a work", async () => {
  expect(await bob.artworks.get({ artworkId: "a1" })).toBeNull();
  await Promise.allSettled([
    bob.artworks.update({ artworkId: "a1", title: "Bob's" }),
    bob.artworks.delete({ artworkId: "a1" }),
    bob.artworks.purge({ artworkId: "a1" }),
    bob.artworks.bulkUpdate({ artworks: [{ artworkId: "a1", artworkType: "print" }] }),
    bob.artworks.setCustomFields({ artworkId: "a1", fields: [{ label: "x", value: "y" }] }),
    bob.tags.setArtworkTags({ artworkId: "a1", tagNames: ["x"] }),
  ]);
  const detail = await ann.artworks.get({ artworkId: "a1" });
  expect(detail).toMatchObject({
    artwork: { title: "a1", artworkType: "other", deletedAt: null },
    customFields: [],
    tags: [],
  });
});
