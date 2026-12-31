// Loaded by Pi: connects the real `turnstash mcp`, and stops Pi before it sends a request that offers any other tool.
import { join } from "node:path";

interface Named {
  readonly name?: string;
}
/** A tool as Anthropic and OpenAI Responses, OpenAI Completions, Bedrock and Google name it. */
interface Tool extends Named {
  readonly function?: Named;
  readonly toolSpec?: Named;
  readonly functionDeclarations?: ReadonlyArray<Named>;
}
interface Tools {
  readonly tools?: ReadonlyArray<Tool>;
}
interface Payload extends Tools {
  readonly input?: ReadonlyArray<Tools>;
  readonly toolConfig?: Tools;
  readonly config?: Tools;
}
interface Pi {
  readonly registerMcpServer: (
    name: string,
    config: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env: Readonly<Record<string, string>>;
      readonly exposure: "direct";
    },
  ) => void;
  readonly on: (
    event: "before_provider_request",
    handler: (event: { readonly payload: Payload }) => void,
  ) => void;
}

/** Tells a run that the check below stopped Pi. */
export const guardExitCode = 3;

// The run makes up this name. A server in the user's own Pi settings would win over one with its name, so a tool that
// carries this name can only come from here.
const name = process.env["PLAYTEST_NAME"] ?? "";
const allowed = `mcp__${name}__find mcp__${name}__read`;

export default (pi: Pi) => {
  pi.registerMcpServer(name, {
    command: "bun",
    args: [join(import.meta.dirname, "../../../agent/src/main.ts"), "mcp"],
    env: {
      TURNSTASH_SERVER: process.env["PLAYTEST_SERVER"] ?? "",
      TURNSTASH_READ_TOKEN: process.env["PLAYTEST_TOKEN"] ?? "",
      TURNSTASH_CONFIG_DIR: process.cwd(),
      TURNSTASH_STATE_DIR: process.cwd(),
    },
    exposure: "direct",
  });
  pi.on("before_provider_request", ({ payload }) => {
    const { input = [], toolConfig = {}, config = {} } = payload;
    // A shape that is not known here counts as another tool, so Pi stops.
    const offered = [payload, ...input, toolConfig, config]
      .flatMap(({ tools }) => tools ?? [])
      .flatMap((tool) => tool.functionDeclarations ?? [tool.function ?? tool.toolSpec ?? tool])
      .map((tool) => tool.name ?? "unnamed")
      .toSorted((a, b) => a.localeCompare(b))
      .join(" ");
    if (offered === allowed) return;
    console.error(`Pi offers other tools: ${offered || "none"}`);
    process.exit(guardExitCode);
  });
};
