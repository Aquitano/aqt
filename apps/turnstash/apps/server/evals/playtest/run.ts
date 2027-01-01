import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { Effect, Result, Schema } from "effect";

import { apiClient, withEmptyDatabase } from "../../test/support.ts";
import { seedArchive } from "../archive.ts";
import { lastScore, recordScore } from "../scores.ts";
import { type PlaytestCase, playtestCases } from "./cases.ts";
import { answerLine, mistakes } from "./grade.ts";
import { guardExitCode } from "./pi-extension.ts";

const { values: flags } = parseArgs({
  options: {
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    model: {
      type: "string",
      default:
        "vercel-ai-gateway/deepseek/deepseek-v4.1-flash:high,openai-codex/gpt-6.2-sol:medium",
    },
    samples: { type: "string", default: "3" },
    record: { type: "boolean", default: false },
  },
});
const { out } = flags;
if (out === undefined) throw new Error("Pass --out <folder>");
const picked = flags.case?.split(",");
const cases = playtestCases.filter(({ id }) => picked?.includes(id) ?? true);
if (cases.length === 0) throw new Error(`No case is named ${flags.case}`);
if (flags.record && picked !== undefined) throw new Error("Record a run of every case");

// The level is part of the name, so that a level set in the user's own Pi never decides.
const models = flags.model
  .split(",")
  .map((name) =>
    /:(?:off|minimal|low|medium|high|xhigh|max)$/.test(name) ? name : `${name}:medium`,
  );
for (const model of models) {
  const [provider = ""] = model.split("/");
  const { exitCode } = Bun.spawnSync(["pi", "auth", "check", "--model", model]);
  if (exitCode !== 0) {
    console.error(
      `Pi is not signed in to ${provider}, which ${model} needs. Run \`pi auth login ${provider}\`, or pick another model from \`pi --list-models\`.`,
    );
    process.exit(1);
  }
}

const Sample = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  thinking: Schema.String,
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
    thinkingLevel: Schema.optionalKey(Schema.String),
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

const token = crypto.randomUUID();
const serverName = `turnstash_${token.slice(0, 8)}`;

/** Serves the made-up sessions to this machine only, while `use` runs. */
const withServer = <A>(
  use: (url: string, names: ReadonlyMap<string, string>) => Promise<A>,
): Promise<A> =>
  withEmptyDatabase(
    Effect.gen(function* () {
      const names = yield* seedArchive;
      const api = yield* apiClient();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: ({ method, url, headers }) => {
          if (headers.get("authorization") !== `Bearer ${token}`)
            return new Response(null, { status: 401 });
          const { pathname, search } = new URL(url);
          return Effect.runPromise(api(method, `${pathname.replace(/^\/api/, "")}${search}`));
        },
      });
      return yield* Effect.promise(() => use(server.url.origin, names)).pipe(
        Effect.ensuring(Effect.promise(() => server.stop(true))),
      );
    }),
  );

// Nothing of the user's reaches the model: no extensions, skills, prompts, instructions or sessions, no built-in tool,
// and an empty folder to work in. The extension stops Pi when it still offers another tool. Without the two system
// prompts, Pi takes the ones in the user's own folder.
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
  "--system-prompt",
  "You are a coding assistant. Help the user with their projects.",
  "--append-system-prompt",
  "",
  "--extension",
  "builtin:mcp",
  "--extension",
  join(import.meta.dir, "pi-extension.ts"),
  "--tools",
  `mcp__${serverName}__find,mcp__${serverName}__read`,
];

const answerWithinMs = 240_000;

const ask = async (
  entry: PlaytestCase,
  model: string,
  server: string,
  names: ReadonlyMap<string, string>,
): Promise<Sample> => {
  const prompt = entry.answer === undefined ? entry.prompt : `${entry.prompt}\n\n${answerLine}`;
  const child = Bun.spawn(["pi", ...piArgs, "--model", model, "--", prompt], {
    cwd: folder,
    env: {
      ...process.env,
      PLAYTEST_SERVER: server,
      PLAYTEST_TOKEN: token,
      PLAYTEST_NAME: serverName,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: answerWithinMs,
  });
  const [output, errors] = await Promise.all([child.stdout.text(), child.stderr.text()]);
  const exitCode = await child.exited;
  // The model was about to get tools that are not ours, so no run may go on.
  if (exitCode === guardExitCode) throw new Error(`${entry.id} on ${model}: ${errors.trim()}`);
  const lines = output.split("\n");
  const said = lines.flatMap((line) => {
    const message = decodeSaid(line);
    return Result.isSuccess(message) ? [message.success.message] : [];
  });
  const last = said.at(-1);
  const calls = said
    .flatMap(({ content }) => content)
    .flatMap(({ type, name = "", arguments: input = null }) =>
      type === "toolCall" ? [{ tool: name.split("__").at(-1) ?? "", input }] : [],
    );
  // A crash or a late answer costs this sample only. The others are paid for.
  const stopped =
    child.signalCode !== null
      ? [`no answer within ${answerWithinMs / 1000} s`]
      : exitCode !== 0
        ? [`Pi failed: ${errors.trim().split("\n").at(-1) ?? ""}`]
        : last?.stopReason === "stop"
          ? []
          : [`stopped: ${last?.stopReason ?? "no answer"}`];
  const text = (last?.content ?? []).map((part) => part.text ?? "").join("");
  return {
    id: entry.id,
    model,
    thinking: last?.thinkingLevel ?? "off",
    mistakes: [
      ...stopped,
      ...mistakes(entry, {
        text: stopped.length === 0 ? text : "",
        calls: calls.map(({ tool, input }) => {
          const read = decodeSession(input);
          const session = Result.isSuccess(read) ? names.get(read.success.session) : undefined;
          return { tool, ...(session === undefined ? {} : { session }) };
        }),
      }),
    ],
    calls,
    refused: lines.filter((line) => Result.isSuccess(decodeRefused(line))).length,
    text,
    costUsd: said.reduce((sum, { usage }) => sum + usage.cost.total, 0),
  };
};

const runs = Array.from({ length: Number(flags.samples) }).flatMap(() =>
  models.flatMap((model) => cases.map((entry) => ({ entry, model }))),
);
const samples = await withServer((url, names) =>
  Effect.runPromise(
    Effect.forEach(
      runs,
      ({ entry, model }) => Effect.promise(() => ask(entry, model, url, names)),
      { concurrency: 6 },
    ),
  ),
).finally(() => rm(folder, { recursive: true, force: true }));
const before =
  flags.baseline === undefined ? [] : decodeSamples(await Bun.file(flags.baseline).text());

interface CaseResult {
  readonly good: number;
  readonly of: number;
  /** Lookups of all samples together. An older score lacks them. */
  readonly calls: number | undefined;
}
const resultsOf = (list: ReadonlyArray<Sample>, model: string) =>
  new Map(
    [
      ...Map.groupBy(
        list.filter((sample) => sample.model === model),
        ({ id }) => id,
      ),
    ].map(([id, mine]): [string, CaseResult] => [
      id,
      {
        good: mine.filter((sample) => sample.mistakes.length === 0).length,
        of: mine.length,
        calls: mine.reduce((sum, sample) => sum + sample.calls.length, 0),
      },
    ]),
  );
const passes = ({ good, of }: CaseResult) => good > of / 2;
const cell = (result: CaseResult | undefined) =>
  result === undefined ? "not run" : `${result.good}/${result.of}`;
const callsEach = (result: CaseResult | undefined) =>
  result === undefined
    ? "not run"
    : result.calls === undefined
      ? "not recorded"
      : (result.calls / result.of).toFixed(1);
const totalOf = (results: ReadonlyArray<CaseResult>) => {
  const sum = (key: "good" | "of") => results.reduce((all, result) => all + result[key], 0);
  const calls = results.reduce<number | undefined>(
    (all, result) =>
      all === undefined || result.calls === undefined ? undefined : all + result.calls,
    0,
  );
  return {
    passed: `${results.filter(passes).length}/${results.length}`,
    good: `${sum("good")}/${sum("of")}`,
    calls,
    each: calls === undefined ? "" : (calls / sum("of")).toFixed(1),
  };
};

const reportOf = async (model: string) => {
  const mine = samples.filter((sample) => sample.model === model);
  const now = resultsOf(samples, model);
  const last = await lastScore("playtest", model);
  // Without a file to compare with, the last recorded run of this model is the baseline.
  const prior =
    flags.baseline === undefined
      ? new Map(
          Object.entries(last?.cases ?? {}).map(([id, good]): [string, CaseResult] => [
            id,
            { good, of: last?.samples ?? 0, calls: last?.caseCalls?.[id] },
          ]),
        )
      : resultsOf(before, model);
  const since =
    flags.baseline ?? (last === undefined ? "nothing yet" : `${last.date}, ${last.commit}`);
  const costUsd = Number(mine.reduce((sum, sample) => sum + sample.costUsd, 0).toFixed(3));
  const thinking = mine[0]?.thinking ?? "off";
  const { passed, good, calls = 0 } = totalOf([...now.values()]);
  const lines = [
    `## ${model}, thinking ${thinking}`,
    "",
    "| Case | Before | Good | Calls each before | Calls each | Result | Mistakes |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...cases.map(({ id }) => {
      const result = now.get(id);
      const own = mine.filter((sample) => sample.id === id);
      const wrong = new Set(own.flatMap((sample) => sample.mistakes));
      const was = prior.get(id);
      const cells = [id, cell(was), cell(result), callsEach(was), callsEach(result)];
      cells.push(result !== undefined && passes(result) ? "pass" : "FAIL", [...wrong].join(", "));
      return `| ${cells.join(" | ")} |`;
    }),
    "",
    `Compared with: ${since}`,
    ...[
      { name: "All", chosen: cases },
      { name: "Tuning", chosen: cases.filter(({ heldOut }) => heldOut !== true) },
      { name: "Held out", chosen: cases.filter(({ heldOut }) => heldOut === true) },
    ].flatMap(({ name, chosen }) => {
      if (chosen.length === 0) return [];
      const shared = chosen.filter(({ id }) => prior.has(id));
      const totals = (results: typeof now, of: ReadonlyArray<PlaytestCase>) => {
        const total = totalOf(of.flatMap(({ id }) => results.get(id) ?? []));
        const spent =
          total.calls === undefined
            ? "calls not recorded"
            : `${total.calls} calls (${total.each} each)`;
        return `${total.passed} cases, ${total.good} answers, ${spent}`;
      };
      const change =
        shared.length === 0
          ? ""
          : ` (the ${shared.length} shared cases: ${totals(prior, shared)} before, ${totals(now, shared)} now)`;
      return `${name}: ${totals(now, chosen)}${change}`;
    }),
    `Calls: ${calls}, refused: ${mine.reduce((sum, { refused }) => sum + refused, 0)}. Cost: $${costUsd}`,
    "",
  ];
  if (flags.record)
    await recordScore({
      eval: "playtest",
      model,
      thinking,
      samples: Number(flags.samples),
      passed,
      good,
      calls,
      caseCalls: Object.fromEntries([...now].map(([id, result]) => [id, result.calls ?? 0])),
      costUsd,
      failed: [...now].flatMap(([id, result]) => (passes(result) ? [] : [id])),
      cases: Object.fromEntries([...now].map(([id, result]) => [id, result.good])),
    });
  return lines.join("\n");
};

const reports: Array<string> = [];
for (const model of models) reports.push(await reportOf(model));
const summary = reports.join("\n");
const failures = samples
  .filter((sample) => sample.mistakes.length > 0)
  .map(({ id, model, mistakes: wrong, calls, text }) =>
    [
      `## ${id}: ${wrong.join(", ")}`,
      model,
      `**Question:** ${cases.find((entry) => entry.id === id)?.prompt ?? ""}`,
      ["**Calls:**", ...calls.map(({ tool, input }) => `- ${tool} ${JSON.stringify(input)}`)].join(
        "\n",
      ),
      `**Answer:**\n\n${text}`,
    ].join("\n\n"),
  );

await mkdir(out, { recursive: true });
await Bun.write(join(out, "results.json"), JSON.stringify(samples, null, 2));
await Bun.write(join(out, "summary.md"), summary);
await Bun.write(join(out, "failures.md"), `${failures.join("\n\n") || "No sample failed."}\n`);
console.log(`${summary}\nWhy samples failed: ${join(out, "failures.md")}`);
process.exit(0);
