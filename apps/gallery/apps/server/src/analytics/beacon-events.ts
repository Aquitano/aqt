import { statEntityKinds, statMetrics } from "@aqt/gallery-db/schema/analytics";
import { z } from "zod";

const beaconEventSchema = z.object({
  entityKind: z.enum(statEntityKinds),
  entityId: z.string().min(1).max(64),
  metric: z.enum(statMetrics),
  /** Only meaningful for `inspect_open`; ignored otherwise. */
  artworkId: z.string().min(1).max(64).optional(),
});

export type BeaconEvent = z.infer<typeof beaconEventSchema>;

/** One batch of anonymous visit events. Capped so a single beacon can't be
 * used to force an unbounded amount of upsert work. */
export const beaconBatchSchema = z.object({
  events: z.array(beaconEventSchema).min(1).max(50),
});

/** Collapse a raw batch into one counter row per (exhibition, metric, artwork)
 * for the given UTC day. `hung` maps each published exhibition to the works on
 * its walls: events for any other exhibition are dropped, and so is an
 * `inspect_open` naming a work that doesn't hang there, so junk ids can't spawn
 * unbounded rows. Metrics without an artwork store the empty string. */
export function planIncrements(
  events: BeaconEvent[],
  hung: ReadonlyMap<string, ReadonlySet<string>>,
  now = new Date(),
) {
  const day = now.toISOString().slice(0, 10);
  const byKey = new Map<string, BeaconEvent & { artworkId: string; day: string; count: number }>();
  for (const event of events) {
    const works = hung.get(event.entityId);
    const artworkId = (event.metric === "inspect_open" && event.artworkId) || "";
    if (!works || (artworkId && !works.has(artworkId))) continue;
    const key = `${event.entityId}\0${event.metric}\0${artworkId}`;
    const row = byKey.get(key) ?? { ...event, artworkId, day, count: 0 };
    row.count += 1;
    byKey.set(key, row);
  }
  return [...byKey.values()];
}
