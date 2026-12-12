import type { Analysis, CacheBreakReport, ReviewTurn, TaskModel } from "./schemas.ts";

interface Suggestion {
  readonly kind: "model" | "edits" | "cache" | "requests" | "concentration";
  readonly title: string;
  readonly evidence: string;
  readonly action: string;
  readonly example?: Pick<ReviewTurn, "conversationId" | "messageKey" | "title">;
}

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});
const integer = new Intl.NumberFormat("en-US");
const perTurn = (row: TaskModel) => row.costUsd / row.turns;

// Compare turns within one task. Missing prices can make a model look cheaper than it is.
const comparisonOf = (rows: ReadonlyArray<TaskModel>) => {
  const priced = rows.filter(
    (row) =>
      row.turns >= 10 && row.unpricedRequests === 0 && row.costUsd > 0 && row.modelId !== "unknown",
  );
  const lowest = new Map<TaskModel["category"], TaskModel>();
  for (const row of priced) {
    const current = lowest.get(row.category);
    if (!current || perTurn(row) < perTurn(current)) lowest.set(row.category, row);
  }
  for (const row of priced.toSorted((a, b) => b.costUsd - a.costUsd)) {
    const alternative = lowest.get(row.category);
    if (alternative && perTurn(row) >= 1.25 * perTurn(alternative)) return { row, alternative };
  }
  return null;
};

const mostTurns = <T extends { readonly turns: number }>(rows: ReadonlyArray<T>) =>
  rows.reduce<T | null>((best, row) => (!best || row.turns > best.turns ? row : best), null);

/** Summarizes observed activity and suggests checks supported by the selected archive window. */
export const insightsOf = (analysis: Analysis, cache?: CacheBreakReport) => {
  const turns = analysis.byCategory.reduce((sum, row) => sum + row.turns, 0);
  const requests = analysis.byModel.reduce((sum, row) => sum + row.requests, 0);
  const examples = analysis.reviewTurns ?? [];
  const suggestions: Suggestion[] = [];
  const edits = examples.toSorted((a, b) => b.retries - a.retries)[0];
  if (edits && edits.retries >= 2) {
    suggestions.push({
      kind: "edits",
      title: "Review repeated edits",
      evidence: `One ${edits.category} turn had ${integer.format(edits.retries)} edits to previously edited files after shell commands.`,
      action:
        "Check the commands between edits. If the agent was running tests, give it the smallest failing test up front.",
      example: edits,
    });
  }
  const comparison = comparisonOf(analysis.byTaskModel ?? []);
  if (comparison) {
    const { row, alternative } = comparison;
    const describe = (item: TaskModel) =>
      `${dollars.format(perTurn(item))} for ${item.modelId} (${integer.format(item.turns)} turns)`;
    suggestions.push({
      kind: "model",
      title: `Compare models on ${row.category} tasks`,
      evidence: `Average cost per turn was ${describe(row)} and ${describe(alternative)}.`,
      action: `Try ${alternative.modelId} on a similar task and compare the result and retries. Task difficulty can vary within a category.`,
    });
  }
  if (cache && cache.breaks > 0) {
    const expired = cache.breaks - cache.unknownLifetime - cache.withinLifetime;
    const live = cache.withinLifetime > 0;
    const row = cache.rows.find((item) => item.withinLifetime === live);
    if (live || expired > 0) {
      const count = live ? cache.withinLifetime : expired;
      suggestions.push({
        kind: "cache",
        title: live ? "Check what changed in the prompt" : "Check pauses between requests",
        evidence: `${integer.format(count)} of ${integer.format(cache.breaks)} large cache rewrites happened ${live ? "within the expected cache lifetime" : "after the expected cache lifetime"}. All rewrites together wrote ${integer.format(cache.writtenTokens)} tokens.`,
        action: live
          ? "Check for compaction, a model switch or a change to the shared instructions. Keep stable instructions at the start of the prompt."
          : "For related work, queue the next step before taking a long break. Check whether the follow-up reuses the same context.",
        ...(row
          ? {
              example: {
                conversationId: row.conversationId,
                messageKey: row.messageKey,
                title: row.conversationTitle,
              },
            }
          : {}),
      });
    }
  }
  for (const longest of examples.toSorted((a, b) => b.requests - a.requests)) {
    const peers = analysis.byCategory.find((row) => row.category === longest.category);
    if (
      !peers?.medianRequests ||
      peers.turns < 10 ||
      longest.requests < Math.max(10, 3 * peers.medianRequests)
    )
      continue;
    suggestions.push({
      kind: "requests",
      title: "Inspect a long turn",
      evidence: `One ${longest.category} turn made ${integer.format(longest.requests)} requests. The median for ${integer.format(peers.turns)} such turns was ${integer.format(peers.medianRequests)}.`,
      action:
        "Look for repeated searches or test runs. Give the agent the relevant file and a stopping condition on the next similar task.",
      example: longest,
    });
    break;
  }
  const pricedTurns = analysis.byTaskModel?.reduce(
    (sum, row) => (row.unpricedRequests ? sum : sum + row.turns),
    0,
  );
  const highest = examples.toSorted((a, b) => b.costUsd - a.costUsd)[0];
  if (
    highest &&
    turns >= 10 &&
    analysis.attributedCostUsd > 0 &&
    pricedTurns === turns &&
    highest.costUsd >= analysis.attributedCostUsd * 0.1 &&
    !suggestions.some((item) => item.example === highest)
  ) {
    suggestions.push({
      kind: "concentration",
      title: "Inspect the most expensive turn",
      evidence: `One ${highest.category} turn accounted for ${dollars.format(highest.costUsd)} of ${dollars.format(analysis.attributedCostUsd)} attributed to turns.`,
      action:
        "Review the tool output and context sent before the expensive requests. Limit long logs to the relevant lines.",
      example: highest,
    });
  }
  const model = mostTurns(analysis.byModel);
  const task = mostTurns(analysis.byCategory);
  const mostUsed = [
    { label: "Primary model", name: model?.modelId, turns: model?.turns },
    { label: "Task", name: task?.category, turns: task?.turns },
    { label: "Tool", ...mostTurns(analysis.byTool) },
    { label: "Command", ...mostTurns(analysis.byCommand) },
    { label: "Skill", ...mostTurns(analysis.bySkill) },
    { label: "MCP server", ...mostTurns(analysis.byMcpServer) },
  ].flatMap(({ label, name, turns: count }) =>
    name && count ? [{ label, name, turns: count }] : [],
  );
  return {
    turns,
    requests,
    attributedCostUsd: analysis.attributedCostUsd,
    unattributedCostUsd: analysis.unattributedCostUsd,
    mostUsed,
    comparison,
    suggestions,
  };
};
