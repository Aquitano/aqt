import { expect, test } from "bun:test";

import { Effect } from "effect";

import { dateWindow } from "../src/filters.ts";
import { computeStats, dailyStats, overallStats } from "../src/stats.ts";
import { refreshMessageCounts, refreshUsage } from "../src/usage.ts";
import { dbTest, insertConversation, insertMessages, insertRequests } from "./support.ts";

for (const [timeZone, from, to, day] of [
  ["Europe/Berlin", "2026-03-28T23:00:00.000Z", "2026-03-29T22:00:00.000Z", "2026-03-29"],
  ["America/New_York", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "2026-11-01"],
  ["Asia/Calcutta", "2026-09-30T18:30:00.000Z", "2026-10-01T18:30:00.000Z", "2026-10-01"],
] as const)
  dbTest(`requests around local midnight stay in the viewer's day in ${timeZone}`, function* () {
    const start = new Date(from);
    const end = new Date(to);
    const id = yield* insertConversation({ startedAt: start, endedAt: end });
    const times = [new Date(+start - 1), start, new Date(+end - 1), end];
    yield* insertRequests(
      id,
      times.map((requestedAt) => ({ requestedAt })),
    );
    yield* refreshUsage();
    const stats = yield* computeStats({ from, to, timeZone });
    expect(stats.overall.requests).toBe(2);
    expect(stats.daily.map((row) => [row.date, row.requests])).toEqual([[day, 2]]);
    expect((yield* dailyStats({ from, to, timeZone })).daily).toEqual(stats.daily);
    expect((yield* computeStats({})).overall.requests).toBe(4);
  });

test("a plain date covers its whole UTC day", () => {
  expect(dateWindow({ from: "2026-03-29", to: "2026-03-29" })).toEqual({
    from: new Date("2026-03-29T00:00:00Z"),
    to: new Date("2026-03-30T00:00:00Z"),
  });
});

dbTest(
  "message counts take the window's messages from conversations with a matching request in it",
  function* () {
    const from = new Date("2026-05-01T00:00:00Z");
    const hour = (offset: number) => new Date(+from + offset * 3_600_000);
    const seed = Effect.fn(function* (requests: Array<number>, messages: Array<number>) {
      const id = yield* insertConversation({ startedAt: hour(-2), endedAt: hour(2) });
      yield* insertRequests(
        id,
        requests.map((offset) => ({ requestedAt: hour(offset) })),
      );
      yield* insertMessages(
        id,
        messages.map((offset) => ({ createdAt: hour(offset) })),
      );
    });
    yield* seed([1, 2], [-1, 1, 2]);
    yield* seed([-1], [-1, 1]);
    yield* refreshUsage();
    yield* refreshMessageCounts();
    const window = { from: from.toISOString(), to: hour(24).toISOString() };
    expect((yield* computeStats(window)).overall.messages).toBe(2);
    expect((yield* computeStats({ ...window, provider: "codex" })).overall.messages).toBe(0);
    expect((yield* computeStats({})).overall.messages).toBe(5);
  },
);

dbTest(
  "a window that starts and ends inside a usage bucket counts exactly its own rows",
  function* () {
    const at = (time: string) => new Date(`2026-05-01T${time}Z`);
    const id = yield* insertConversation({ startedAt: at("18:00:00"), endedAt: at("20:00:00") });
    // Midnight in Kathmandu, at UTC+05:45, is 18:15 UTC.
    const times = [
      "18:06:59.999",
      "18:07:00",
      "18:14:59.999",
      "18:15:00",
      "18:59:59.999",
      "19:00:00",
      "19:07:59.999",
      "19:08:00",
    ].map(at);
    yield* insertRequests(
      id,
      times.map((requestedAt, index) => ({
        requestedAt,
        inputTokens: 10 ** index,
        cacheWriteTokens: 1,
        cacheWrite1hTokens: 2,
      })),
    );
    yield* insertMessages(
      id,
      times.map((createdAt) => ({ createdAt })),
    );
    yield* refreshUsage();
    yield* refreshMessageCounts();

    const window = (from: string, to: string) => ({
      from: at(from).toISOString(),
      to: at(to).toISOString(),
      timeZone: "Asia/Kathmandu",
    });
    const wide = window("18:07:00", "19:08:00");
    const stats = yield* computeStats(wide);
    expect(stats.overall).toMatchObject({
      requests: 6,
      unpricedRequests: 6,
      messages: 6,
      inputTokens: 1_111_110,
      cacheWriteTokens: 18,
    });
    expect(stats.daily.map((row) => [row.date, row.inputTokens])).toEqual([
      ["2026-05-01", 110],
      ["2026-05-02", 1_111_000],
    ]);
    expect(yield* overallStats(wide)).toEqual(stats.overall);
    expect((yield* dailyStats(wide)).daily).toEqual(stats.daily);
    expect(yield* overallStats(window("18:07:00", "18:14:00"))).toMatchObject({
      requests: 1,
      messages: 1,
      inputTokens: 10,
    });
    expect(yield* overallStats(window("18:14:00", "18:16:00"))).toMatchObject({
      requests: 2,
      messages: 2,
      inputTokens: 1_100,
    });
  },
);
