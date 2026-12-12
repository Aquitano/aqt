import { expect, test } from "vite-plus/test";

import { insightsOf } from "../src/insights.ts";
import type { Analysis, TaskModel } from "../src/schemas.ts";

const row: TaskModel = {
  category: "coding",
  modelId: "primary",
  turns: 30,
  requests: 90,
  costUsd: 9,
  unpricedRequests: 0,
};
const analysis: Analysis = {
  byCategory: [
    { category: "coding", turns: 30, editTurns: 4, retries: 1, costUsd: 9, medianRequests: 3 },
  ],
  byModel: [],
  byTool: [],
  byCommand: [],
  bySkill: [],
  byMcpServer: [],
  attributedCostUsd: 9,
  unattributedCostUsd: 0,
};

test("a model suggestion compares the same task with enough fully priced turns", () => {
  const alternative = { ...row, modelId: "alternative", costUsd: 6 };
  const compare = (other: TaskModel) =>
    insightsOf({ ...analysis, byTaskModel: [row, other] }).comparison;
  expect(compare(alternative)).toEqual({ row, alternative });
  expect(compare({ ...alternative, category: "planning" })).toBeNull();
  expect(compare({ ...alternative, turns: 8, costUsd: 1 })).toBeNull();
  expect(compare({ ...alternative, unpricedRequests: 1 })).toBeNull();
  expect(compare({ ...alternative, costUsd: 8.5 })).toBeNull();
});

test("request outliers link to the turn and an unknown cache lifetime yields no advice", () => {
  const example = {
    conversationId: "8a774de2-2015-48a5-b623-61b0f87c9153",
    messageKey: "task",
    title: "Example",
    firstSeq: 1,
    projectKey: "test",
    category: "coding",
    modelId: "primary",
    requests: 17,
    retries: 1,
    costUsd: 2,
  } as const;
  const result = insightsOf(
    {
      ...analysis,
      byCategory: [
        ...analysis.byCategory,
        {
          category: "planning",
          turns: 10,
          editTurns: 0,
          retries: 0,
          costUsd: 1,
          medianRequests: 40,
        },
      ],
      reviewTurns: [
        example,
        { ...example, category: "planning", requests: 40, messageKey: "normal" },
      ],
      byTaskModel: [row],
    },
    {
      breaks: 1,
      withinLifetime: 0,
      unknownLifetime: 1,
      writtenTokens: 30000,
      rewriteCostUsd: 1,
      rows: [],
    },
  );
  expect(result.suggestions).toMatchObject([
    { kind: "requests", example: { conversationId: example.conversationId, messageKey: "task" } },
  ]);
  const costs = (group: TaskModel) =>
    insightsOf({
      ...analysis,
      byTaskModel: [group],
      reviewTurns: [{ ...example, requests: 3 }],
    }).suggestions;
  expect(costs(row)).toMatchObject([{ kind: "concentration" }]);
  expect(costs({ ...row, turns: 29 })).toEqual([]);
  expect(costs({ ...row, unpricedRequests: 1 })).toEqual([]);
});
