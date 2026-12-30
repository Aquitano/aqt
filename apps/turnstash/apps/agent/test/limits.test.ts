import { expect, test } from "bun:test";

import { claudeLimitReadings } from "../src/limits.ts";

const fetchedAtMs = Date.UTC(2026, 10, 5, 11, 48);

const accountUuid = "cd7d976f-5376-49b8-b1e0-a88a12f6af96";
const account = "c0e9e8483c581817";

test("reads the session and weekly windows and nothing else from Claude's state file", () => {
  const readings = claudeLimitReadings(
    JSON.stringify({
      oauthAccount: {
        accountUuid,
        organizationUuid: "0b0f4c2e-0000-4000-8000-000000000001",
        organizationRateLimitTier: "default_claude_max_5x",
        emailAddress: "a@b.c",
      },
      cachedUsageUtilization: {
        fetchedAtMs,
        accountUuid,
        utilization: {
          five_hour: { utilization: 20, resets_at: "2026-11-05T12:40:00.810473+00:00" },
          seven_day: { utilization: 124, resets_at: "2026-11-09T21:00:00.810501+00:00" },
          seven_day_opus: null,
        },
      },
    }),
  );
  expect(readings).toEqual([
    {
      provider: "claude",
      windowMinutes: 300,
      observedAt: "2026-11-05T11:48:00.000Z",
      usedPercent: 20,
      resetsAt: "2026-11-05T12:40:00.810Z",
      plan: "default_claude_max_5x",
      account,
    },
    {
      provider: "claude",
      windowMinutes: 10_080,
      observedAt: "2026-11-05T11:48:00.000Z",
      usedPercent: 100,
      resetsAt: "2026-11-09T21:00:00.810Z",
      plan: "default_claude_max_5x",
      account,
    },
  ]);
});

test("skips a cache left over from the account that was signed in before", () => {
  const state = {
    cachedUsageUtilization: {
      fetchedAtMs,
      accountUuid,
      utilization: { five_hour: { utilization: 20, resets_at: "2026-11-05T12:40:00+00:00" } },
    },
  };
  expect(claudeLimitReadings(JSON.stringify(state))).toHaveLength(1);
  expect(
    claudeLimitReadings(JSON.stringify({ ...state, oauthAccount: { accountUuid: "other" } })),
  ).toEqual([]);
});

test("yields no readings without a usable cache", () => {
  expect(claudeLimitReadings("")).toEqual([]);
  expect(claudeLimitReadings(JSON.stringify({ oauthAccount: null }))).toEqual([]);
  expect(
    claudeLimitReadings(
      JSON.stringify({
        cachedUsageUtilization: {
          fetchedAtMs,
          utilization: { five_hour: { utilization: 20, resets_at: null } },
        },
      }),
    ),
  ).toEqual([]);
});
