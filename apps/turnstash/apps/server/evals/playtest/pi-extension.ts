// Loaded by Pi: connects the real `turnstash mcp`, and stops Pi before it sends a request that offers any other tool.
import { join } from "node:path";

interface Tools {
  readonly tools?: ReadonlyArray<{ readonly name?: string }>;
}
interface Payload extends Tools {
  readonly input?: ReadonlyArray<Tools>;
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

const allowed = "mcp__turnstash__find mcp__turnstash__read";

export default (pi: Pi) => {
  pi.registerMcpServer("turnstash", {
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
    const offered = [payload, ...(payload.input ?? [])]
      .flatMap(({ tools }) => tools ?? [])
      .map(({ name = "unnamed" }) => name)
      .toSorted((a, b) => a.localeCompare(b))
      .join(" ");
    if (offered === allowed) return;
    console.error(`Pi offers other tools: ${offered || "none"}`);
    process.exit(3);
  });
};
