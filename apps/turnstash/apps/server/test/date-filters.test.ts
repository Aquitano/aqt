import { expect, setDefaultTimeout, test } from "bun:test";

import { Effect } from "effect";

import { Db } from "../src/db/client.ts";
import { conversations, messages, modelRequests } from "../src/db/schema.ts";
import { dateWindow } from "../src/filters.ts";
import { computeStats, dailyStats, overallStats } from "../src/stats.ts";
import { refreshMessageCounts, refreshUsage } from "../src/usage.ts";
import { runTest } from "./support.ts";

setDefaultTimeout(30_000);

test("local midnight requests stay in the viewer's day across DST changes and legacy zone names", async () => {
  for (const filter of [
    {
      from: "2026-03-28T23:00:00.000Z",
      to: "2026-03-29T22:00:00.000Z",
      timeZone: "Europe/Berlin",
      day: "2026-03-29",
    },
    {
      from: "2026-11-01T04:00:00.000Z",
      to: "2026-11-02T05:00:00.000Z",
      timeZone: "America/New_York",
      day: "2026-11-01",
    },
    {
      from: "2026-09-30T18:30:00.000Z",
      to: "2026-10-01T18:30:00.000Z",
      timeZone: "Asia/Calcutta",
      day: "2026-10-01",
    },
  ]) {
    await runTest(
      Effect.gen(function* () {
        const db = yield* Db;
        const [conversation] = yield* db
          .insert(conversations)
          .values({
            provider: "claude",
            conversationKey: "local-midnight",
            startedAt: new Date(filter.from),
            endedAt: new Date(filter.to),
            parserVersion: 1,
          })
          .returning({ id: conversations.id });
        if (conversation === undefined) return yield* Effect.die("missing test conversation");
        yield* db.insert(modelRequests).values(
          [
            new Date(Date.parse(filter.from) - 1),
            new Date(filter.from),
            new Date(Date.parse(filter.to) - 1),
            new Date(filter.to),
          ].map((requestedAt, index) => ({
            conversationId: conversation.id,
            provider: "claude" as const,
            requestKey: `request-${index}`,
            modelRaw: "claude-sonnet-4-5",
            modelId: "claude-sonnet-4-5",
            requestedAt,
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            cacheWrite1hTokens: 0,
            reasoningTokens: 0,
            usageBasis: "reported" as const,
          })),
        );
        yield* refreshUsage();
        const stats = yield* computeStats(filter);
        expect(stats.overall.requests).toBe(2);
        expect(stats.daily.map((row) => [row.date, row.requests])).toEqual([[filter.day, 2]]);
        expect((yield* dailyStats(filter)).daily).toEqual(stats.daily);
        expect((yield* computeStats({})).overall.requests).toBe(4);
      }),
    );
  }
  expect(dateWindow({ from: "2026-03-29", to: "2026-03-29" })).toEqual({
    from: new Date("2026-03-29T00:00:00Z"),
    to: new Date("2026-03-30T00:00:00Z"),
  });
});

test("message counts take the window's messages from conversations with a matching request in it", async () => {
  const from = new Date("2026-05-01T00:00:00Z");
  const to = new Date("2026-05-02T00:00:00Z");
  const hour = (offset: number) => new Date(from.getTime() + offset * 3_600_000);
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const inserted = yield* db
        .insert(conversations)
        .values(
          ["billed", "idle"].map((conversationKey) => ({
            provider: "claude" as const,
            conversationKey,
            startedAt: hour(-2),
            endedAt: hour(2),
            parserVersion: 1,
          })),
        )
        .returning({ id: conversations.id, key: conversations.conversationKey });
      const idOf = (key: string) => inserted.find((row) => row.key === key)?.id ?? "";
      yield* db.insert(modelRequests).values(
        (
          [
            ["billed", hour(1)],
            ["billed", hour(2)],
            ["idle", hour(-1)],
          ] as const
        ).map(([key, requestedAt], index) => ({
          conversationId: idOf(key),
          provider: "claude" as const,
          requestKey: `request-${index}`,
          modelRaw: "claude-sonnet-4-5",
          modelId: "claude-sonnet-4-5",
          requestedAt,
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          cacheWrite1hTokens: 0,
          reasoningTokens: 0,
          usageBasis: "reported" as const,
        })),
      );
      yield* db.insert(messages).values(
        (
          [
            ["billed", hour(-1)],
            ["billed", hour(1)],
            ["billed", hour(2)],
            ["idle", hour(-1)],
            ["idle", hour(1)],
          ] as const
        ).map(([key, createdAt], seq) => ({
          conversationId: idOf(key),
          messageKey: `message-${seq}`,
          seq,
          role: "user" as const,
          createdAt,
          parts: [],
          text: "",
        })),
      );
      yield* refreshUsage();
      yield* refreshMessageCounts();
      const window = { from: from.toISOString(), to: to.toISOString() };
      expect((yield* computeStats(window)).overall.messages).toBe(2);
      expect((yield* computeStats({ ...window, provider: "codex" })).overall.messages).toBe(0);
      expect((yield* computeStats({})).overall.messages).toBe(5);
    }),
  );
});

const at = (time: string) => new Date(`2026-05-01T${time}Z`);

test("a window that starts and ends inside a usage bucket counts exactly its own rows", async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const conversationId = crypto.randomUUID();
      yield* db.insert(conversations).values({
        id: conversationId,
        provider: "claude",
        conversationKey: "partial",
        startedAt: at("18:00:00"),
        endedAt: at("20:00:00"),
        parserVersion: 1,
      });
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
      yield* db.insert(modelRequests).values(
        times.map((requestedAt, index) => ({
          conversationId,
          provider: "claude" as const,
          requestKey: `request-${index}`,
          modelRaw: "claude-sonnet-4-5",
          modelId: "claude-sonnet-4-5",
          requestedAt,
          inputTokens: 10 ** index,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 1,
          cacheWrite1hTokens: 2,
          reasoningTokens: 0,
          usageBasis: "reported" as const,
        })),
      );
      yield* db.insert(messages).values(
        times.map((createdAt, seq) => ({
          conversationId,
          messageKey: `message-${seq}`,
          seq,
          role: "user" as const,
          createdAt,
          parts: [],
          text: "",
        })),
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
    }),
  );
});
