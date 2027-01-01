import { expect, test } from "bun:test";

import { emptyUsage, type RequestSpeed, type UnpricedReason } from "@aqt/turnstash-core";

import {
  bundledEntries,
  type Catalog,
  catalogVersion,
  makeCatalog,
  withRules,
} from "../src/catalog.ts";
import { refreshedEntries } from "../src/litellm.ts";
import { lookupPrice, priceRequest, repricedModels } from "../src/price.ts";
import { resolveModel } from "../src/resolve.ts";

const catalog = makeCatalog(bundledEntries);
const priced = (
  from: Catalog,
  modelRaw: string,
  usage: Partial<typeof emptyUsage>,
  speed?: RequestSpeed,
) => {
  const valuation = priceRequest(from, { modelRaw, usage: { ...emptyUsage, ...usage }, speed });
  if (valuation.kind !== "priced") throw new Error(`expected priced, got ${valuation.reason}`);
  return valuation;
};
const unpriced = (reason: UnpricedReason, priceKey: string | null = null) => ({
  kind: "unpriced" as const,
  reason,
  priceKey,
});
const valued = (from: Catalog, modelRaw: string, speed?: RequestSpeed) =>
  priceRequest(from, { modelRaw, usage: emptyUsage, speed });

test("every bundled fallback row beats a shorter primary key", () => {
  for (const [model, tuple] of Object.entries(bundledEntries.fallback)) {
    if (catalog.primary.has(model)) continue;
    const [input, output] = tuple;
    if (input == null || output == null) continue;
    const found = lookupPrice(catalog, model);
    expect(found?.costs.inputPerToken).toBe(input);
    expect(found?.costs.outputPerToken).toBe(output);
  }
  for (const model of ["glm-4.7-flashx", "mistral-medium-3.1"])
    expect(lookupPrice(catalog, model)?.priceKey).toBe(model);
});

test("variants resolve before prefix fallback, and free and exacto suffixes are remote", () => {
  const million = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  expect(priced(catalog, "claude-opus-4-5:thinking", million).costUsd).toBeCloseTo(30);
  expect(resolveModel(catalog, "claude-opus-4-5:thinking").modelId).toBe("claude-opus-4-5");
  const routed = makeCatalog({
    primary: {
      "openrouter/vendor/model:exacto": [2e-6, 3e-6],
      "openrouter/vendor/model:free": [0, 0],
      "vendor/model": [4e-6, 5e-6],
    },
    fallback: {},
  });
  expect(priced(routed, "openrouter/vendor/model:exacto", million).costUsd).toBeCloseTo(5);
  for (const modelRaw of ["openrouter/vendor/model:free", "openrouter/vendor/unknown:free"])
    expect(valued(routed, modelRaw)).toEqual(unpriced("free_model"));
  expect(valued(routed, "ollama/model:latest")).toEqual(unpriced("local_model"));
});

test("OpenCode and Pi route names preserve regional and Vertex rows", () => {
  const raw = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
  const million = { inputTokens: 1_000_000 };
  const expected = priced(catalog, raw, million);
  for (const model of [`amazon-bedrock/${raw}`, `bedrock/${raw}`]) {
    expect(priced(catalog, model, million).costUsd).toBeCloseTo(expected.costUsd);
    expect(resolveModel(catalog, model)).toEqual({
      modelId: "claude-sonnet-4-5",
      route: "bedrock",
    });
  }
  expect(priced(catalog, "google-vertex/gemini-2.5-pro", million).costUsd).toBeCloseTo(
    priced(catalog, "vertex_ai/gemini-2.5-pro", million).costUsd,
  );
  expect(resolveModel(catalog, "google-vertex/gemini-2.5-pro").route).toBe("vertex");
  expect(resolveModel(catalog, "anthropic.claude-opus-4-6-v1").modelId).toBe("claude-opus-4-6");
  expect(resolveModel(catalog, "amazon-bedrock/claude-opus-4-6-v1").modelId).toBe(
    "claude-opus-4-6",
  );
});

test("prefix fallback selects the longest hyphen boundary and preserves leading delimiters", () => {
  const prefixes = makeCatalog({
    primary: { family: [1e-6, 2e-6], "family-pro": [3e-6, 4e-6] },
    fallback: {},
  });
  expect(lookupPrice(prefixes, "family-pro-extra")?.priceKey).toBe("family-pro");
  expect(lookupPrice(prefixes, "family-proextra")?.priceKey).toBe("family");
  expect(lookupPrice(prefixes, "familyextra")).toBeNull();
  expect(lookupPrice(prefixes, "unknown-extra")).toBeNull();

  const leading = makeCatalog({ primary: { "": [1e-6, 2e-6] }, fallback: {} });
  expect(lookupPrice(leading, "-extra-part")?.priceKey).toBe("");
  expect(lookupPrice(leading, "unknown-extra")).toBeNull();
});

test("a case-insensitive hit on a prefixed-only key reports that prefixed key", () => {
  const prefixed = makeCatalog({ primary: { "acme/Widget-1": [1e-6, 2e-6] }, fallback: {} });
  expect(lookupPrice(prefixed, "acme/widget-1")?.priceKey).toBe("acme/widget-1");
});

test("5m and 1h cache writes bill at their own rates", () => {
  const rated = makeCatalog({ primary: { "cache-model": [1e-6, 4e-6, 2e-6, 5e-7] }, fallback: {} });
  const valuation = priced(rated, "cache-model-20250929", {
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheWriteTokens: 1_000_000,
    cacheWrite1hTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
  });
  expect(valuation.priceKey).toBe("cache-model");
  expect(valuation.breakdown.inputUsd).toBeCloseTo(1);
  expect(valuation.breakdown.outputUsd).toBeCloseTo(4);
  expect(valuation.breakdown.cacheWriteUsd).toBeCloseTo(2);
  expect(valuation.breakdown.cacheWrite1hUsd).toBeCloseTo(3.2);
  expect(valuation.breakdown.cacheReadUsd).toBeCloseTo(0.5);
  expect(valuation.costUsd).toBeCloseTo(10.7);
});

test("Bedrock cross-region ids price at the Bedrock row and resolve to the base model", () => {
  const raw = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
  const regional = makeCatalog({
    primary: { "claude-sonnet-4-5": [1e-6, 5e-6], [raw]: [1.1e-6, 5.5e-6] },
    fallback: {},
  });
  expect(lookupPrice(regional, raw)?.priceKey).toBe(raw);
  expect(priced(regional, raw, { inputTokens: 1_000_000 }).breakdown.inputUsd).toBeCloseTo(1.1);
  expect(resolveModel(regional, raw)).toEqual({
    modelId: "claude-sonnet-4-5",
    route: "bedrock",
  });
  expect(resolveModel(regional, "claude-sonnet-4-5", "amazon-bedrock").route).toBe("bedrock");
});

test("aliases, gateway prefixes and vertex pins collapse to one model id", () => {
  expect(resolveModel(catalog, "Claude Sonnet 4.5").modelId).toBe("claude-sonnet-4-5");
  expect(resolveModel(catalog, "openrouter/anthropic/claude-opus-4.6")).toEqual({
    modelId: "claude-opus-4-6",
    route: "openrouter",
  });
  expect(resolveModel(catalog, "claude-sonnet-4-5@20250929")).toEqual({
    modelId: "claude-sonnet-4-5",
    route: "vertex",
  });
  expect(resolveModel(catalog, "GPT-5.3 Codex (high reasoning)").modelId).toBe("gpt-5.3-codex");
  expect(lookupPrice(catalog, "cliproxy/zcode/glm-5.3")?.priceKey).toBe("z-ai/glm-5.3");
  expect(lookupPrice(catalog, "opencode-go/glm-5.3-flash")?.priceKey).toBe("glm-5.3-flash");
  expect(resolveModel(catalog, "opencode-go/deepseek-v4-pro").modelId).toBe("deepseek-v4-pro");
});

test("fast mode applies the catalog multiplier and reasoning is not billed twice", () => {
  const rated = makeCatalog({
    primary: { "fast-model": [1e-6, 2e-6, null, null, 2] },
    fallback: {},
  });
  const usage = { outputTokens: 1_000, reasoningTokens: 900 };
  const standard = priced(rated, "fast-model", usage);
  const fast = priced(rated, "fast-model", usage, "fast");
  expect(standard.costUsd).toBeCloseTo(0.002);
  expect(fast.costUsd).toBeCloseTo(0.004);
  expect(fast.breakdown.multiplier).toBe(2);
});

test("Codex speeds cost what LiteLLM lists for their tier, and an unlisted speed is unpriced", () => {
  const standard = {
    input_cost_per_token: 1e-5,
    output_cost_per_token: 5e-5,
    cache_creation_input_token_cost: 1.25e-5,
    cache_read_input_token_cost: 1e-6,
  };
  const entries = refreshedEntries(bundledEntries, {
    "all-tiers": {
      ...standard,
      input_cost_per_token_priority: 2e-5,
      output_cost_per_token_priority: 1e-4,
      cache_creation_input_token_cost_priority: 2.5e-5,
      cache_read_input_token_cost_priority: 2e-6,
      input_cost_per_token_ultrafast: 6e-5,
      output_cost_per_token_ultrafast: 3e-4,
    },
    "uneven-tier": {
      ...standard,
      input_cost_per_token_priority: 2e-5,
      output_cost_per_token_priority: 7.5e-5,
    },
    "no-tier": standard,
  });
  const listed = makeCatalog(entries);
  // 10,000 x $10 + 200,000 x $1 + 4,000 x $12.50 + 1,000 x $50 per million = $0.10 + $0.20 + $0.05 + $0.05.
  const usage = {
    inputTokens: 10_000,
    cacheReadTokens: 200_000,
    cacheWriteTokens: 4_000,
    outputTokens: 1_000,
  };
  expect(priced(listed, "all-tiers", usage).costUsd).toBeCloseTo(0.4, 10);
  expect(priced(listed, "all-tiers", usage, "fast").costUsd).toBeCloseTo(0.8, 10);
  expect(priced(listed, "all-tiers", usage, "ultrafast").costUsd).toBeCloseTo(2.4, 10);
  for (const [model, speed] of [
    ["all-tiers", "unknown"],
    ["uneven-tier", "fast"],
    ["no-tier", "fast"],
    ["no-tier", "ultrafast"],
  ] as const) {
    expect(priced(listed, model, usage).costUsd).toBeCloseTo(0.4, 10);
    expect(valued(listed, model, speed)).toEqual(unpriced("unknown_speed", model));
  }

  // $5 per million input at 2.5x, and $50 per million output at 6x.
  const million = { inputTokens: 1_000_000 };
  expect(priced(catalog, "gpt-5.5", million, "fast").costUsd).toBeCloseTo(12.5, 10);
  expect(
    priced(catalog, "gpt-6-astra", { outputTokens: 1_000_000 }, "ultrafast").costUsd,
  ).toBeCloseTo(300, 10);

  const withoutTiers = makeCatalog({
    primary: { "all-tiers": [1e-5, 5e-5, 1.25e-5, 1e-6] },
    fallback: {},
  });
  expect(repricedModels(withoutTiers, listed, ["all-tiers"])).toEqual(["all-tiers"]);
});

test("unknown, local and zero-rate models come back unpriced with a reason", () => {
  expect(valued(catalog, "totally-made-up-9000")).toEqual(unpriced("unknown_model"));
  expect(valued(catalog, "qwen3.6:35b-a3b-bf16")).toEqual(unpriced("local_model"));
  expect(valued(catalog, "opencode/x-preview-f-free")).toEqual(unpriced("free_model"));
  expect(resolveModel(catalog, "github-copilot/claude-sonnet-4.5").modelId).toBe(
    "claude-sonnet-4-5",
  );
  const stubbed = makeCatalog({ primary: { "free-stub": [0, 0, null, null, null] }, fallback: {} });
  expect(valued(stubbed, "free-stub")).toEqual(unpriced("zero_rate", "free-stub"));
});

test("a model or route hint named after an Object.prototype member is unknown, not a crash", () => {
  for (const name of ["toString", "constructor", "__proto__"]) {
    expect(valued(catalog, name)).toEqual(unpriced("unknown_model"));
    expect(resolveModel(catalog, name, name)).toEqual({ modelId: name, route: null });
  }
});

test("catalog versions are stable across key order and refreshes carry dropped rows forward", () => {
  const reordered = {
    primary: Object.fromEntries(Object.entries(bundledEntries.primary).reverse()),
    fallback: bundledEntries.fallback,
  };
  expect(catalogVersion(reordered)).toBe(catalog.version);
  expect(catalog.version).toMatch(/^litellm-[a-f0-9]{16}$/);
  const refreshed = refreshedEntries(bundledEntries, {
    "anthropic/claude-sonnet-4-5": {
      input_cost_per_token: 4e-6,
      output_cost_per_token: 2e-5,
      cache_read_input_token_cost: 4e-7,
    },
    sample_spec: { input_cost_per_token: 1 },
  });
  const next = makeCatalog(refreshed);
  expect(next.version).not.toBe(catalog.version);
  const million = { inputTokens: 1_000_000 };
  expect(
    priced(next, "claude-sonnet-4-5", {
      ...million,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
    }).costUsd,
  ).toBeCloseTo(24.4);
  for (const model of ["composer-2", "gpt-5.5"]) {
    expect(priced(next, model, million)).toEqual(priced(catalog, model, million));
  }
});

test("a model dropped, re-listed at a new rate and dropped again keeps the newer rate", () => {
  const listed = (rate: number) => ({
    "drift-model": { input_cost_per_token: rate, output_cost_per_token: rate },
  });
  const dropped = refreshedEntries(
    refreshedEntries({ primary: {}, fallback: {} }, listed(1e-6)),
    {},
  );
  const droppedAgain = refreshedEntries(refreshedEntries(dropped, listed(2e-6)), {});
  expect(
    priced(makeCatalog(droppedAgain), "drift-model", { inputTokens: 1_000_000 }).costUsd,
  ).toBeCloseTo(2);
});

test("repricedModels lists only the models a new catalog prices differently", () => {
  const before = makeCatalog({
    primary: { "gpt-6-sol": [2e-6, 1e-5], "gpt-6-luna": [1e-6, 5e-6] },
    fallback: {},
  });
  const after = makeCatalog({
    primary: {
      "gpt-6-sol": [2e-6, 1e-5],
      "gpt-6-luna": [1.5e-6, 5e-6],
      "gpt-6.1-sol": [2e-6, 1e-5],
    },
    fallback: {},
  });
  expect(
    repricedModels(before, after, [
      "gpt-6-sol",
      "gpt-6-luna-2026-09-22",
      "gpt-6.1-sol",
      "qwen3:8b",
    ]),
  ).toEqual(["gpt-6-luna-2026-09-22", "gpt-6.1-sol"]);
});

test("cloud aliases price normally while quantized local variants stay unpriced", () => {
  const expected = priced(catalog, "gpt-5.5", { inputTokens: 1_000 });
  for (const model of [
    "openai-codex:gpt-5.5",
    "omniroute:gpt-5.5",
    "gpt-5.5:cloud",
    "gpt-5.5:thinking",
  ]) {
    expect(priced(catalog, model, { inputTokens: 1_000 })).toEqual(expected);
  }
  for (const modelRaw of ["gpt-5.5:latest", "gpt-5.5-q4_K_M", "omniroute:qwen3:8b"]) {
    expect(valued(catalog, modelRaw)).toEqual(unpriced("local_model"));
  }
});

test("user rules beat the catalog: rates, aliases, classifications and the version they change", () => {
  const ruled = makeCatalog(
    withRules(bundledEntries, {
      "My-Proxy-Model": { kind: "alias", target: "claude-opus-5" },
      "qwen38-27b": { kind: "rate", inputPerMillion: 1, outputPerMillion: 2 },
      "claude-sonnet-4-5": { kind: "rate", inputPerMillion: 0, outputPerMillion: 0 },
      "codex-auto-review": { kind: "unpriced", reason: "subscription" },
    }),
  );
  const million = { ...emptyUsage, inputTokens: 1_000_000, outputTokens: 1_000_000 };
  expect(ruled.version).not.toBe(catalog.version);
  expect(makeCatalog(withRules(bundledEntries, {})).version).toBe(catalog.version);

  expect(priceRequest(ruled, { modelRaw: "opencode-go/qwen38-27b", usage: million })).toMatchObject(
    { kind: "priced", priceKey: "user:qwen38-27b", costUsd: 3 },
  );
  expect(valued(ruled, "claude-sonnet-4-5")).toEqual(
    unpriced("zero_rate", "user:claude-sonnet-4-5"),
  );
  const bedrock = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";
  expect(priceRequest(ruled, { modelRaw: bedrock, usage: million })).toMatchObject({
    kind: "priced",
    priceKey: bedrock,
  });
  expect(valued(ruled, "codex-auto-review")).toEqual(
    unpriced("subscription_model", "user:codex-auto-review"),
  );

  const aliased = priceRequest(ruled, { modelRaw: "my-proxy-model", usage: million });
  expect(aliased).toEqual(priceRequest(ruled, { modelRaw: "claude-opus-5", usage: million }));
  expect(resolveModel(ruled, "MY-PROXY-MODEL").modelId).toBe("claude-opus-5");
  expect(resolveModel(catalog, "my-proxy-model").modelId).toBe("my-proxy-model");
});

test("user rules win over prompt tiers, alias targets keep their case and unpriced status, and route prefixes regroup", () => {
  const ruled = makeCatalog(
    withRules(bundledEntries, {
      "grok-4.6": { kind: "rate", inputPerMillion: 1, outputPerMillion: 1 },
      "gpt-5.5": { kind: "unpriced", reason: "subscription" },
      "proxy-gpt": { kind: "alias", target: "GPT-5.5" },
      "openrouter/weird-model": { kind: "alias", target: "Claude-Opus-5" },
    }),
  );
  expect(
    priceRequest(ruled, { modelRaw: "grok-4.6", usage: { ...emptyUsage, inputTokens: 300_000 } }),
  ).toMatchObject({ kind: "priced", costUsd: 0.3 });
  expect(valued(ruled, "proxy-gpt")).toEqual(unpriced("subscription_model", "user:gpt-5.5"));
  expect(resolveModel(ruled, "openrouter/weird-model").modelId).toBe("claude-opus-5");
  expect(resolveModel(ruled, "openrouter/weird-model").route).toBe("openrouter");
});
