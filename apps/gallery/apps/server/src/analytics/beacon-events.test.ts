import { expect, test } from "bun:test";

import { type BeaconEvent, planIncrements } from "./beacon-events";

const hung = new Map([
  ["m1", new Set(["a1", "a2"])],
  ["m2", new Set<string>()],
]);
const NOW = new Date("2026-07-07T23:30:00Z");

/** Counts by "entity:metric:artwork". */
function count(...events: [entityId: string, metric: BeaconEvent["metric"], artworkId?: string][]) {
  const rows = planIncrements(
    events.map(([entityId, metric, artworkId]) => ({
      entityKind: "exhibition",
      entityId,
      metric,
      artworkId,
    })),
    hung,
    NOW,
  );
  return Object.fromEntries(
    rows.map((row) => [`${row.entityId}:${row.metric}:${row.artworkId}`, row.count]),
  );
}

test("folds a batch by exhibition, metric and inspected artwork", () => {
  expect(
    count(
      ["m1", "page_view"],
      ["m1", "page_view", "ignored"],
      ["m1", "session_entered"],
      ["m1", "inspect_open", "a1"],
      ["m1", "inspect_open", "a1"],
      ["m1", "inspect_open", "a2"],
      ["m1", "inspect_open"],
      ["m2", "page_view"],
    ),
  ).toEqual({
    "m1:page_view:": 2,
    "m1:session_entered:": 1,
    "m1:inspect_open:a1": 2,
    "m1:inspect_open:a2": 1,
    "m1:inspect_open:": 1,
    "m2:page_view:": 1,
  });
});

test("drops unpublished exhibitions and works that don't hang there", () => {
  expect(
    count(["draft", "page_view"], ["m1", "inspect_open", "unhung"], ["m2", "inspect_open", "a1"]),
  ).toEqual({});
});

test("buckets by UTC day", () => {
  const [row] = planIncrements(
    [{ entityKind: "exhibition", entityId: "m1", metric: "page_view" }],
    hung,
    NOW,
  );
  expect(row?.day).toBe("2026-07-07");
});
