import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Schema } from "effect";

export const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) =>
  Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));

export const withDirectory = async (body: (path: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), "turnstash-test-"));
  try {
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

export const withServer = async (
  respond: (url: URL, request: Request) => Response,
  body: (server: string) => Promise<void>,
) => {
  const server = Bun.serve({ port: 0, fetch: (request) => respond(new URL(request.url), request) });
  try {
    await body(server.url.origin);
  } finally {
    await server.stop(true);
  }
};

const cliEnv = (directory: string, env: Readonly<Record<string, string>>) => ({
  HOME: directory,
  USERPROFILE: directory,
  APPDATA: directory,
  LOCALAPPDATA: directory,
  TURNSTASH_CONFIG_DIR: join(directory, "config"),
  TURNSTASH_STATE_DIR: join(directory, "state"),
  ...env,
});
// A release runs these tests against the executable it is about to publish.
const executable = process.env["TURNSTASH_EXECUTABLE"];
const cli =
  executable === undefined
    ? [process.execPath, join(import.meta.dir, "../src/main.ts")]
    : [executable];

const decodeAnswer = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** Runs `turnstash mcp` and answers with the server's reply to each request, as an MCP client gets it. */
export const withMcp = async (
  directory: string,
  env: Readonly<Record<string, string>>,
  body: (
    request: (method: string, params: Schema.JsonObject) => Promise<Schema.Json>,
  ) => Promise<void>,
) => {
  const child = Bun.spawn([...cli, "mcp"], {
    env: cliEnv(directory, env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const send = async (message: Schema.JsonObject) => {
    await child.stdin.write(`${JSON.stringify(message)}\n`);
    await child.stdin.flush();
  };
  let buffered = "";
  let id = 0;
  const request = async (method: string, params: Schema.JsonObject) => {
    await send({ jsonrpc: "2.0", id: ++id, method, params });
    while (!buffered.includes("\n")) {
      const { done, value } = await lines.read();
      if (done) throw new Error("the MCP server closed its output");
      buffered += value;
    }
    const end = buffered.indexOf("\n");
    const answer = decodeAnswer(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    return answer;
  };
  try {
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await body(request);
    await child.stdin.end();
    await child.exited;
  } finally {
    child.kill();
  }
};

export const startCli = (
  directory: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
  input = "",
) =>
  Bun.spawn([...cli, ...args], {
    env: cliEnv(directory, env),
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });

export const runCli = async (
  directory: string,
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
  input = "",
) => {
  const child = startCli(directory, args, env, input);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};
