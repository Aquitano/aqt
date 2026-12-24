import { db } from "@aqt/gallery-db";
import { museumStat } from "@aqt/gallery-db/schema/analytics";
import { exhibition } from "@aqt/gallery-db/schema/exhibition";
import { and, eq, inArray, sql } from "drizzle-orm";

import { type BeaconEvent, planIncrements } from "./beacon-events";

/** Fold a beacon batch into the day counters. Events for an exhibition that is
 * unknown or unpublished are dropped silently, so the endpoint never confirms
 * whether an id exists. */
export async function recordBeaconEvents(events: BeaconEvent[]): Promise<void> {
  const published = await db.query.exhibition.findMany({
    columns: { id: true },
    where: and(
      inArray(
        exhibition.id,
        events.map((e) => e.entityId),
      ),
      eq(exhibition.isPublished, true),
    ),
    with: {
      rooms: { columns: {}, with: { placements: { columns: { artworkId: true } } } },
    },
  });
  const hung = new Map(
    published.map((e) => [
      e.id,
      new Set(e.rooms.flatMap((r) => r.placements.map((p) => p.artworkId))),
    ]),
  );
  const increments = planIncrements(events, hung);
  if (increments.length === 0) return;
  await db
    .insert(museumStat)
    .values(increments)
    .onConflictDoUpdate({
      target: [
        museumStat.entityKind,
        museumStat.entityId,
        museumStat.metric,
        museumStat.artworkId,
        museumStat.day,
      ],
      set: { count: sql`${museumStat.count} + excluded.count` },
    });
}
