import { expect, test } from "bun:test";

import { visit } from "@aqt/gallery-db/schema/gallery";

import { createDiskStore } from "../media/store";
import { addArtworks, callAs, db } from "../testing/database";

const { purgeUserData } = await import("./clerk");

test("purging a user takes everything they own and nothing else", async () => {
  await Promise.all(
    ["gone", "stays"].map(async (userId) => {
      await addArtworks(userId, `${userId}-work`);
      await callAs(userId).exhibitions.create({ name: userId });
      await db.insert(visit).values({ id: userId, userId, title: "Met", startedAt: new Date() });
    }),
  );

  await purgeUserData("gone", createDiskStore("/nonexistent"));

  const left = await Promise.all([
    db.query.artwork.findMany(),
    db.query.exhibition.findMany(),
    db.query.visit.findMany(),
  ]);
  expect(left.map((rows) => rows.length)).toEqual([1, 1, 1]);
  expect(left[0][0]?.userId).toBe("stays");
});
