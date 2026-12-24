import type { RouteId } from "@aqt/turnstash-core";

export type RoutedModel = {
  readonly route: RouteId;
  readonly baseModel: string;
};

const providerFields: ReadonlyMap<string, RouteId> = new Map(
  Object.entries({
    bedrock: "bedrock",
    "amazon-bedrock": "bedrock",
    openrouter: "openrouter",
    vertex: "vertex",
    vertex_ai: "vertex",
    "google-vertex": "vertex",
  }),
);

const prefixRoutes: ReadonlyArray<readonly [string, RouteId]> = [
  ["bedrock/", "bedrock"],
  ["amazon-bedrock/", "bedrock"],
  ["openrouter/", "openrouter"],
  ["vertex_ai/", "vertex"],
  ["vertex/", "vertex"],
  ["google-vertex/", "vertex"],
];

// Bedrock foundation-model id: `[<inference profile>.]<vendor>.<model>[-v<major>:<minor>]`.
// Only the two vendors that emit coding transcripts are recognised, so a plain
// dotted id from anywhere else (`deepseek.v3.2`, `glm-4.7`) is left alone.
const bedrockId =
  /^(?:(?:us|eu|apac|global|jp|au|us-gov)\.)?(?:anthropic|openai)\.([a-z0-9][a-z0-9.-]*?)(?:-v\d+(?::\d+)?)?$/i;

const vertexPinnedId = /^(.+)@[A-Za-z0-9.-]+$/;

const leaf = (model: string): string =>
  model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;

const bedrockModel = (model: string): RoutedModel | null => {
  const baseModel = bedrockId.exec(model)?.[1];
  return baseModel === undefined ? null : { route: "bedrock", baseModel };
};

/// The billing door a model id names, with the door's wrapping removed, or null
/// for a plain vendor id. Pure: no catalog lookup, safe on the parse path.
export const modelRoute = (model: string): RoutedModel | null => {
  const direct = bedrockModel(model);
  if (direct) return direct;

  for (const [prefix, route] of prefixRoutes) {
    if (!model.toLowerCase().startsWith(prefix)) continue;
    const rest = model.slice(prefix.length);
    if (rest === "") return null;
    if (route === "bedrock")
      return (
        bedrockModel(leaf(rest)) ?? {
          route,
          baseModel: leaf(rest).replace(/-v\d+(?::\d+)?$/i, ""),
        }
      );
    return { route, baseModel: rest };
  }

  const pinned = vertexPinnedId.exec(model)?.[1];
  if (pinned !== undefined) return { route: "vertex", baseModel: pinned };

  return null;
};

/// The route a provider's own endpoint field names (`model_provider`, `providerID`),
/// or null for any value not in `providerFields`.
export const routeFromProviderField = (value: string | null | undefined): RouteId | null =>
  providerFields.get(value?.trim().toLowerCase() ?? "") ?? null;
