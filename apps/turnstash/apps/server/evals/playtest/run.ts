import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { Effect, Result, Schema } from "effect";

import { testDatabaseUrl, withEmptyDatabase } from "../../test/support.ts";
import { seedArchive } from "../archive.ts";
import { type PlaytestCase, playtestCases } from "./cases.ts";
import { mistakes } from "./grade.ts";

const { values: flags } = parseArgs({
  options: {
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    model: {
      type: "string",
      default: "vercel-ai-gateway/deepseek/deepseek-v4.1-flash,openai-codex/gpt-6.2-sol:medium",
    },
    samples: { type: "string", default: "3" },
  },
});
const { out } = flags;
if (out === undefined) throw new Error("Pass --out <folder>");
const picked = flags.case?.split(",");
const cases = playtestCases.filter(({ id }) => picked?.includes(id) ?? true);
if (cases.length === 0) throw new Error(`No case is named ${flags.case}`);

const Sample = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  mistakes: Schema.Array(Schema.String),
  calls: Schema.Array(Schema.Struct({ tool: Schema.String, input: Schema.Json })),
  /** Calls the tool turned down, such as one with arguments that do not fit together. */
  refused: Schema.Number,
  text: Schema.String,
  costUsd: Schema.Number,
});
type Sample = typeof Sample.Type;
const decodeSamples = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Sample)));

/** The part of Pi's JSON events that says what the model did. */
const Said = Schema.Struct({
  type: Schema.Literal("message_end"),
  message: Schema.Struct({
    role: Schema.Literal("assistant"),
    content: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optionalKey(Schema.String),
        name: Schema.optionalKey(Schema.String),
        arguments: Schema.optionalKey(Schema.Json),
      }),
    ),
    stopReason: Schema.String,
    usage: Schema.Struct({ cost: Schema.Struct({ total: Schema.Number }) }),
  }),
});
const Refused = Schema.Struct({
  type: Schema.Literal("message_end"),
  message: Schema.Struct({ role: Schema.Literal("toolResult"), isError: Schema.Literal(true) }),
});
const decodeRefused = Schema.decodeUnknownResult(Schema.fromJsonString(Refused));
const decodeSaid = Schema.decodeUnknownResult(Schema.fromJsonString(Said));
const decodeSession = Schema.decodeUnknownResult(Schema.Struct({ session: Schema.String }));

const serverToken = "playtest";
const freePort = () => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } });
  probe.stop();
  return probe.port;
};
const startServer = async () => {
  const url = `http://127.0.0.1:${freePort()}`;
  const server = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/main.ts")], {
    env: {
      ...process.env,
      DATABASE_URL: testDatabaseUrl,
      ADMIN_TOKEN: serverToken,
      PORT: new URL(url).port,
      PRICING_REFRESH_HOURS: "0",
    },
    stdout: "ignore",
    stderr: "inherit",
  });
  for (let tries = 0; tries < 100; tries++) {
    const healthy = await fetch(`${url}/api/health`).then(
      ({ ok }) => ok,
      () => false,
    );
    if (healthy) return { url, stop: () => server.kill() };
    await Bun.sleep(200);
  }
  server.kill();
  throw new Error("The server did not start");
};

// Nothing of the user's reaches the model: no extensions, skills, prompts, instructions or sessions, no built-in tool,
// and an empty folder to work in. The extension stops Pi when it still offers another tool.
const folder = await mkdtemp(join(tmpdir(), "turnstash-playtest-"));
const piArgs = [
  "--print",
  "--mode",
  "json",
  "--no-session",
  "--no-approve",
  "--offline",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-context-files",
  "--extension",
  "builtin:mcp",
  "--extension",
  join(import.meta.dir, "pi-extension.ts"),
  "--tools",
  "mcp__turnstash__find,mcp__turnstash__read",
];

const ask = async (
  entry: PlaytestCase,
  model: string,
  server: string,
  names: ReadonlyMap<string, string>,
): Promise<Sample> => {
  const child = Bun.spawn(["pi", ...piArgs, "--model", model, "--", entry.prompt], {
    cwd: folder,
    env: { ...process.env, PLAYTEST_SERVER: server, PLAYTEST_TOKEN: serverToken },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 240_000,
  });
  const [output, errors] = await Promise.all([child.stdout.text(), child.stderr.text()]);
  if ((await child.exited) !== 0) throw new Error(`${entry.id} on ${model}: ${errors.trim()}`);
  const lines = output.split("\n");
  const said = lines.flatMap((line) => {
    const message = decodeSaid(line);
    return Result.isSuccess(message) ? [message.success.message] : [];
  });
  const last = said.at(-1);
  if (last?.stopReason !== "stop")
    throw new Error(`${entry.id} on ${model} did not finish: ${last?.stopReason}`);
  const calls = said
    .flatMap(({ content }) => content)
    .flatMap(({ type, name = "", arguments: input = null }) =>
      type === "toolCall" ? [{ tool: name.split("__").at(-1) ?? "", input }] : [],
    );
  const text = last.content.map((part) => part.text ?? "").join("");
  return {
    id: entry.id,
    model,
    mistakes: mistakes(entry, {
      text,
      calls: calls.map(({ tool, input }) => {
        const read = decodeSession(input);
        const session = Result.isSuccess(read) ? names.get(read.success.session) : undefined;
        return { tool, ...(session === undefined ? {} : { session }) };
      }),
    }),
    calls,
    refused: lines.filter((line) => Result.isSuccess(decodeRefused(line))).length,
    text,
    costUsd: said.reduce((sum, { usage }) => sum + usage.cost.total, 0),
  };
};

const names = await withEmptyDatabase(seedArchive);
const server = await startServer();
const models = flags.model.split(",");
const runs = Array.from({ length: Number(flags.samples) }).flatMap(() =>
  models.flatMap((model) => cases.map((entry) => ({ entry, model }))),
);
const samples = await Effect.runPromise(
  Effect.forEach(
    runs,
    ({ entry, model }) => Effect.promise(() => ask(entry, model, server.url, names)),
    { concurrency: 6 },
  ),
).finally(server.stop);

const before =
  flags.baseline === undefined ? undefined : decodeSamples(await Bun.file(flags.baseline).text());
const resultOf = (list: ReadonlyArray<Sample>, id: string, model: string) => {
  const mine = list.filter((sample) => sample.id === id && sample.model === model);
  if (mine.length === 0) return undefined;
  const good = mine.filter((sample) => sample.mistakes.length === 0).length;
  const calls = mine.reduce((sum, sample) => sum + sample.calls.length, 0) / mine.length;
  return { good, of: mine.length, calls, passed: good > mine.length / 2 };
};
type CaseResult = NonNullable<ReturnType<typeof resultOf>>;
const cell = (result: CaseResult | undefined) =>
  result === undefined ? "not run" : `${result.good}/${result.of}, ${result.calls.toFixed(1)}`;
const sumOf = (results: ReadonlyArray<CaseResult>, key: "good" | "of") =>
  results.reduce((all, result) => all + result[key], 0);
const totalOf = (
  list: ReadonlyArray<Sample>,
  model: string,
  chosen: ReadonlyArray<PlaytestCase>,
) => {
  const results = chosen.flatMap(({ id }) => resultOf(list, id, model) ?? []);
  const passed = results.filter((result) => result.passed).length;
  return `${passed}/${results.length} cases, ${sumOf(results, "good")}/${sumOf(results, "of")} samples`;
};
const parts = [
  { name: "All", chosen: cases },
  { name: "Tuning", chosen: cases.filter(({ heldOut }) => heldOut !== true) },
  { name: "Held out", chosen: cases.filter(({ heldOut }) => heldOut === true) },
];

const summary = models
  .flatMap((model) => {
    const mine = samples.filter((sample) => sample.model === model);
    return [
      `## ${model}`,
      "",
      `| Case | Kind | ${before === undefined ? "" : "Before | "}Good samples, calls each | Result | Mistakes |`,
      `| --- | --- | ${before === undefined ? "" : "--- | "}--- | --- | --- |`,
      ...cases.map(({ id, kind }) => {
        const result = resultOf(samples, id, model);
        const wrong = mine.flatMap((sample) => (sample.id === id ? sample.mistakes : []));
        const cells = [
          id,
          kind,
          ...(before === undefined ? [] : [cell(resultOf(before, id, model))]),
          cell(result),
          result?.passed === true ? "pass" : "FAIL",
          [...new Set(wrong)].join(", "),
        ];
        return `| ${cells.join(" | ")} |`;
      }),
      "",
      ...parts.flatMap(({ name, chosen }) => [
        ...(before === undefined ? [] : [`${name} before: ${totalOf(before, model, chosen)}`]),
        `${name}: ${totalOf(samples, model, chosen)}`,
      ]),
      `Calls: ${mine.reduce((sum, { calls }) => sum + calls.length, 0)}, refused: ${mine.reduce((sum, { refused }) => sum + refused, 0)}`,
      `Cost: $${mine.reduce((sum, { costUsd }) => sum + costUsd, 0).toFixed(3)}`,
      "",
    ];
  })
  .join("\n");

await mkdir(out, { recursive: true });
await Bun.write(join(out, "results.json"), JSON.stringify(samples, null, 2));
await Bun.write(join(out, "summary.md"), summary);
console.log(summary);
process.exit(0);
