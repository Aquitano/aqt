import type { FindQuery, FindResult } from "@aqt/turnstash-api";
import { Effect } from "effect";

import type { FindCase } from "./cases.ts";

export interface Row {
  readonly id: string;
  readonly open: boolean;
  readonly heldOut: boolean;
  /** Where the wanted session came, from 1, or null when it did not come at all. */
  readonly rank: number | null;
  /** Null for a case that wants no hit. */
  readonly wanted: string | null;
  readonly passed: boolean;
  readonly order: ReadonlyArray<string>;
}

/** Runs one case. `nameOf` turns a hit into the name its case knows the session by. */
export const gradeCase = <E, R>(
  entry: FindCase,
  find: (query: FindQuery) => Effect.Effect<FindResult, E, R>,
  nameOf: (hit: FindResult["hits"][number]) => string,
) =>
  Effect.map(find({ query: entry.query, limit: 10, ...entry.filter }), ({ hits }): Row => {
    const order = hits.map(nameOf);
    const at = entry.session === null ? -1 : order.indexOf(entry.session);
    const hit = hits[at];
    const found =
      hit !== undefined &&
      at < (entry.within ?? 5) &&
      (entry.source === undefined || hit.source === entry.source) &&
      (entry.excerpt === undefined || hit.excerpt.includes(entry.excerpt));
    return {
      id: entry.id,
      open: entry.open ?? false,
      heldOut: entry.heldOut ?? false,
      rank: hit === undefined ? null : at + 1,
      wanted: entry.session,
      passed:
        (entry.session === null ? hits.length === 0 : found) &&
        (entry.absent ?? []).every((name) => !order.includes(name)),
      order,
    };
  });

export const scoreOf = (rows: ReadonlyArray<Row>) => {
  const asked = rows.filter((row) => row.wanted !== null);
  const within = (most: number) =>
    asked.filter((row) => row.rank !== null && row.rank <= most).length;
  return {
    first: within(1),
    top5: within(5),
    of: asked.length,
    // The mean of 1/rank: 1 when every session comes first.
    mrr: asked.reduce((sum, { rank }) => sum + (rank === null ? 0 : 1 / rank), 0) / asked.length,
  };
};
