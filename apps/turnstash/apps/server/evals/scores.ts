import { join } from "node:path";

import { Schema } from "effect";

const Score = Schema.Struct({
  eval: Schema.Literals(["find", "playtest"]),
  date: Schema.String,
  commit: Schema.String,
  /** The search eval runs none. */
  model: Schema.optionalKey(Schema.String),
  thinking: Schema.optionalKey(Schema.String),
  samples: Schema.optionalKey(Schema.Number),
  passed: Schema.String,
  good: Schema.optionalKey(Schema.String),
  calls: Schema.optionalKey(Schema.Number),
  costUsd: Schema.optionalKey(Schema.Number),
  first: Schema.optionalKey(Schema.String),
  top5: Schema.optionalKey(Schema.String),
  mrr: Schema.optionalKey(Schema.Number),
  failed: Schema.Array(Schema.String),
  /** Per case, the good samples or the rank, which 0 says is missing. Two runs compare on the cases they share. */
  cases: Schema.Record(Schema.String, Schema.Number),
});
export type Score = typeof Score.Type;

const file = join(import.meta.dir, "scores.json");
const read = async () =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Score)))(await Bun.file(file).text());

/** The newest recorded run of this eval, on this model if it has one. */
export const lastScore = async (name: Score["eval"], model?: string) =>
  (await read()).findLast((score) => score.eval === name && score.model === model);

/** Adds a run to the scores in the repository, one per line so that a diff stays readable. */
export const recordScore = async (score: Omit<Score, "date" | "commit">) => {
  const git = Bun.spawnSync(["git", "describe", "--always", "--dirty", "--exclude", "*"]);
  const { eval: name, ...rest } = score;
  const entry: Score = {
    eval: name,
    date: new Date().toISOString().slice(0, 10),
    commit: git.stdout.toString().trim(),
    ...rest,
  };
  const lines = [...(await read()), entry].map((line) => `  ${JSON.stringify(line)}`);
  await Bun.write(file, `[\n${lines.join(",\n")}\n]\n`);
};
