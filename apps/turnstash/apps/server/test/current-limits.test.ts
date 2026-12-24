import { expect } from "bun:test";

import { sql } from "drizzle-orm";
import { Clock, Effect } from "effect";

import { currentLimitWindows, currentLimitsReport } from "../src/current-limits.ts";
import { Db } from "../src/db/client.ts";
import { machineRoster } from "../src/stats.ts";
import { dbTest, insertMachines, insertSamples, machineA, machineB } from "./support.ts";

const minute = 60_000;

dbTest(
  "current quota reads omit history and preserve the burn anchor for a clock one minute behind",
  function* () {
    yield* insertSamples("claude", 300, [
      [-120, 120, 60],
      [-90, 120, 70],
      [-60.5, 120, 77],
      [-45, 120, 80],
      [0, 120, 90],
      [-420, 60, 10],
      [-1, 60, 100],
    ]);
    yield* insertSamples("codex", 300, [[-60, -30, 100]]);
    const report = yield* currentLimitsReport();
    expect(report.providers.map(({ windows }) => windows.length)).toEqual([1]);
    const window = report.providers[0]!.windows[0]!;
    expect(window).toMatchObject({ outcome: "open", usedPercent: 90, firstUsedPercent: 60 });
    expect(window.points.map((point) => point.usedPercent)).toEqual([70, 77, 80, 90]);
    const clientNow = Date.parse(report.generatedAt) - minute;
    expect(
      window.points.findLast((point) => Date.parse(point.at) <= clientNow - 60 * minute),
    ).toMatchObject({ usedPercent: 70 });
  },
);

dbTest("the machine roster is ordered by name", function* () {
  yield* insertMachines;
  expect(yield* machineRoster()).toEqual([
    { id: machineA, name: "a" },
    { id: machineB, name: "b" },
  ]);
});

dbTest("reset drift preserves the original alert identity across polling cutoffs", function* () {
  const now = yield* Clock.currentTimeMillis;
  yield* insertSamples("claude", 300, [
    [-120, -11, 20],
    [-40, -5, 50],
    [-6, 1, 95],
  ]);
  for (const at of [now - 5 * minute, now]) {
    const windows = yield* currentLimitWindows(at);
    expect(windows).toMatchObject([
      { open: { firstObservedAtMs: now - 120 * minute, firstUsedPercent: 20, usedPercent: 95 } },
    ]);
  }
});

dbTest("current quota and machine reads do not touch model requests", function* () {
  const db = yield* Db;
  yield* insertMachines;
  yield* db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.execute(sql`ALTER TABLE model_requests RENAME TO unavailable_requests`);
      const read = Effect.all([currentLimitsReport(), machineRoster()]);
      const [report, roster] = yield* read.pipe(Effect.provideService(Db, tx));
      expect(report.providers).toEqual([]);
      expect(roster.map(({ id }) => id)).toEqual([machineA, machineB]);
      yield* tx.execute(sql`ALTER TABLE unavailable_requests RENAME TO model_requests`);
    }),
  );
});
