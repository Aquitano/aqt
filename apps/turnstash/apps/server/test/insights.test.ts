import { expect } from "bun:test";

import { PlanEndsBeforeStart, PlanOverlap } from "@aqt/turnstash-api";
import type { ProviderId } from "@aqt/turnstash-core";
import { Effect } from "effect";

import { changePlan, createPlan, listPlans, updatePlan } from "../src/admin.ts";
import { Db } from "../src/db/client.ts";
import { conversationMachines } from "../src/db/schema.ts";
import { applyCommitBatch, commitsForConversation, commitsForProject } from "../src/git.ts";
import { computeStats, subscriptionValues } from "../src/stats.ts";
import { refreshUsage } from "../src/usage.ts";
import { dbTest, insertConversation, insertMachines, insertRequests, machineA } from "./support.ts";

const projectPath = "/home/dev/project";
const at = (minute: number) => new Date(Date.UTC(2026, 8, 21, 9, minute));

const seedSpend = Effect.fn("test.seedSpend")(function* (
  provider: ProviderId,
  costByMinute: Readonly<Record<number, number>>,
) {
  yield* insertMachines;
  const requests = Object.entries(costByMinute).map(([minute, costUsd]) => ({
    provider,
    requestedAt: at(Number(minute)),
    costUsd,
  }));
  const conversationId = yield* insertConversation({
    provider,
    projectPath,
    projectKey: "project",
    startedAt: at(0),
    endedAt: at(30),
  });
  const db = yield* Db;
  yield* db.insert(conversationMachines).values({ conversationId, machineId: machineA });
  yield* insertRequests(conversationId, requests);
  yield* refreshUsage([conversationId]);
  return conversationId;
});

const claudePro = {
  provider: "claude",
  name: "Claude Pro",
  monthlyPrice: 20,
  currency: "EUR",
  startedOn: "2026-01-01",
} as const;
const claudeMax = { name: "Claude Max 5x", monthlyPrice: 100 };

dbTest(
  "each commit is charged for its conversation's spend since the previous commit",
  function* () {
    const conversationId = yield* seedSpend("claude", { 0: 1, 10: 2, 20: 4, 30: 8 });
    const repo = "github.com/acme/project";
    const commit = (n: number, minute: number) => ({
      repo,
      sha: n.toString(16).padStart(40, "0"),
      parents: [],
      authoredAt: at(minute).toISOString(),
      committedAt: at(minute).toISOString(),
      subject: `commit ${n}`,
      ref: "main",
      onDefaultBranch: true,
    });
    yield* applyCommitBatch(machineA, {
      machineId: machineA,
      repositories: [{ path: projectPath, repo, remote: repo }],
      commits: [commit(1, 10), commit(2, 20)],
    });

    const linked = yield* commitsForConversation(conversationId);
    expect(linked.map((row) => [row.subject, row.costUsd])).toEqual([
      ["commit 2", 4],
      ["commit 1", 3],
    ]);
    expect((yield* commitsForProject("project")).map((row) => row.costUsd)).toEqual([4, 3]);
  },
);

dbTest(
  "subscription value sets each provider's prorated plans beside its API-equivalent spend",
  function* () {
    yield* seedSpend("claude", { 0: 4, 5: 6 });
    yield* seedSpend("codex", { 0: 2 });
    const plan = (provider: ProviderId, monthlyPrice: number, endedOn?: string) =>
      createPlan({
        provider,
        name: `${provider} plan`,
        monthlyPrice,
        startedOn: "2026-01-01",
        ...(endedOn === undefined ? {} : { endedOn }),
      });
    yield* plan("claude", 100);
    yield* plan("codex", 20);
    yield* plan("copilot", 10);
    yield* plan("cursor", 20, "2026-08-15");

    const stats = yield* computeStats({ from: "2026-09-01", to: "2026-09-30" });
    expect(
      stats.subscriptions.map(({ provider, plans, planCosts, apiUsd }) => [
        provider,
        plans,
        planCosts.map(({ currency, amount }) => `${amount.toFixed(6)} ${currency}`),
        apiUsd.toFixed(6),
      ]),
    ).toEqual([
      ["claude", ["claude plan"], ["100.000000 USD"], "10.000000"],
      ["codex", ["codex plan"], ["20.000000 USD"], "2.000000"],
      ["copilot", ["copilot plan"], ["10.000000 USD"], "0.000000"],
    ]);
  },
);

dbTest("a plan period may not overlap another period of the same provider", function* () {
  const pro = yield* createPlan(claudePro);
  yield* createPlan({
    provider: "codex",
    name: "ChatGPT Plus",
    monthlyPrice: 20,
    startedOn: "2026-01-01",
  });
  const earlier = yield* createPlan({
    provider: "claude",
    ...claudeMax,
    startedOn: "2025-10-01",
    endedOn: "2025-12-31",
  });

  expect(yield* updatePlan(earlier.id, { endedOn: "2026-01-01" }).pipe(Effect.flip)).toEqual(
    new PlanOverlap({ existing: pro }),
  );
  expect(
    yield* createPlan({
      provider: "claude",
      name: "Claude Max 20x",
      monthlyPrice: 200,
      startedOn: "2026-06-01",
      endedOn: "2026-06-30",
    }).pipe(Effect.flip),
  ).toEqual(new PlanOverlap({ existing: pro }));
  expect(yield* listPlans()).toEqual([
    pro,
    expect.objectContaining({ provider: "codex" }),
    earlier,
  ]);
});

dbTest(
  "changing a plan ends the current period the day before and opens the next, or changes nothing",
  function* () {
    const pro = yield* createPlan(claudePro);
    const max = yield* changePlan(pro.id, {
      ...claudeMax,
      effectiveOn: "2026-03-01",
    });
    expect(max).toMatchObject({ currency: "EUR", startedOn: "2026-03-01", endedOn: null });
    expect(yield* listPlans()).toEqual([max, { ...pro, endedOn: "2026-02-28" }]);

    const ended = yield* updatePlan(max.id, { endedOn: "2026-04-30" });
    const before = yield* listPlans();
    expect(
      yield* changePlan(ended.id, {
        name: "Claude Pro",
        monthlyPrice: 20,
        effectiveOn: "2026-06-01",
      }).pipe(Effect.flip),
    ).toEqual(new PlanEndsBeforeStart({ startedOn: "2026-06-01", endedOn: "2026-04-30" }));
    expect(yield* listPlans()).toEqual(before);
  },
);

dbTest(
  "subscription value prorates each side of a plan change in the plan's own currency",
  function* () {
    const pro = yield* createPlan(claudePro);
    yield* changePlan(pro.id, {
      ...claudeMax,
      effectiveOn: "2026-09-16",
    });
    yield* createPlan({
      provider: "cursor",
      name: "Cursor Pro",
      monthlyPrice: 20,
      startedOn: "2026-09-01",
    });

    expect(
      yield* subscriptionValues(
        { from: "2026-09-01", to: "2026-09-30" },
        null,
        new Map([["claude", 50]]),
      ),
    ).toEqual([
      {
        provider: "claude",
        plans: ["Claude Pro", "Claude Max 5x"],
        planCosts: [{ currency: "EUR", amount: 60 }],
        apiUsd: 50,
      },
      {
        provider: "cursor",
        plans: ["Cursor Pro"],
        planCosts: [{ currency: "USD", amount: 20 }],
        apiUsd: 0,
      },
    ]);
  },
);
