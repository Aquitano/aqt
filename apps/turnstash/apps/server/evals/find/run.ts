import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { FindQuery, FindResult } from "@aqt/turnstash-api";
import { Effect, Schema } from "effect";

import { find } from "../../src/find.ts";
import { withEmptyDatabase } from "../../test/support.ts";
import { seedArchive } from "../archive.ts";
import { lastScore, recordScore } from "../scores.ts";
import { type FindCase, findCases } from "./cases.ts";
import { gradeCase, type Row, scoreOf } from "./grade.ts";

const { values: flags } = parseArgs({
  options: {
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    private: { type: "string" },
    record: { type: "boolean", default: false },
  },
});
const { out } = flags;
if (out === undefined) throw new Error("Pass --out <folder>");
if (flags.record && (flags.case !== undefined || flags.private !== undefined))
  throw new Error("Record a run of every made-up case");

const Rows = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      open: Schema.Boolean,
      heldOut: Schema.Boolean,
      rank: Schema.NullOr(Schema.Number),
      wanted: Schema.NullOr(Schema.String),
      passed: Schema.Boolean,
      order: Schema.Array(Schema.String),
    }),
  ),
);
const PrivateCases = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      session: Schema.String,
      within: Schema.optionalKey(Schema.Number),
      ...FindQuery.fields,
    }),
  ),
);

const picked = flags.case?.split(",");
const pick = (cases: ReadonlyArray<FindCase>) => {
  const chosen = cases.filter(({ id }) => picked?.includes(id) ?? true);
  if (chosen.length === 0) throw new Error(`No case is named ${flags.case}`);
  return chosen;
};

const madeUp = () =>
  withEmptyDatabase(
    Effect.gen(function* () {
      const names = yield* seedArchive;
      return yield* Effect.forEach(pick(findCases), (entry) =>
        gradeCase(entry, find, (hit) => names.get(hit.session) ?? ""),
      );
    }),
  );

/** Asks a running server about sessions of one's own. */
const ownSessions = async (file: string) => {
  const server = process.env["TURNSTASH_SERVER"];
  const token = process.env["TURNSTASH_READ_TOKEN"];
  if (server === undefined || token === undefined)
    throw new Error("Set TURNSTASH_SERVER and TURNSTASH_READ_TOKEN");
  const ask = (query: FindQuery) =>
    Effect.promise(async () => {
      const params = new URLSearchParams(
        Object.entries(query).map(([key, value]): [string, string] => [key, `${value}`]),
      );
      const response = await fetch(new URL(`/api/find?${params.toString()}`, server), {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error(`The server answered ${response.status}`);
      return Schema.decodeUnknownSync(FindResult)(await response.json());
    });
  const cases = Schema.decodeUnknownSync(PrivateCases)(await Bun.file(file).text());
  return Effect.runPromise(
    Effect.forEach(
      pick(
        cases.map(({ id, session, within = 5, query, ...filter }) => ({
          id,
          from: file,
          query,
          filter,
          session,
          within,
        })),
      ),
      (entry) =>
        gradeCase(entry, ask, ({ session, parent }) =>
          parent !== null && parent === entry.session ? parent : session,
        ),
    ),
  );
};

const rows = flags.private === undefined ? await madeUp() : await ownSessions(flags.private);
const last = flags.private === undefined ? await lastScore("find") : undefined;
// Ranks of the run to compare with, where 0 says missing: a results file, or else the last recorded run.
const before =
  flags.baseline === undefined
    ? new Map(Object.entries(last?.cases ?? {}))
    : new Map(
        Schema.decodeUnknownSync(Rows)(await Bun.file(flags.baseline).text()).map(
          ({ id, rank }): [string, number] => [id, rank ?? 0],
        ),
      );
const since =
  flags.baseline ?? (last === undefined ? "nothing yet" : `${last.date}, ${last.commit}`);

const place = (rank: number | undefined) =>
  rank === undefined ? "not run" : rank === 0 ? "missing" : `${rank}`;
const lineOf = (row: Row) => {
  const [was, now] = [before.get(row.id), row.rank ?? 0];
  const result = row.passed ? "pass" : row.open ? "open" : "FAIL";
  const better = (was === 0 ? Infinity : (was ?? now)) - (now === 0 ? Infinity : now);
  const change = was === undefined || was === now ? "" : better > 0 ? " (better)" : " (worse)";
  const ranks = row.wanted === null ? ["none wanted", "none wanted"] : [place(was), place(now)];
  return `| ${[row.id, ...ranks].join(" | ")} | ${result}${change} |`;
};
const show = (list: ReadonlyArray<Row>) => {
  const { first, top5, of, mrr } = scoreOf(list);
  return `first ${first}/${of}, top 5 ${top5}/${of}, MRR ${mrr.toFixed(3)}`;
};
const totals = (name: string, part: (row: Row) => boolean) => {
  const chosen = rows.filter((row) => row.wanted !== null && part(row));
  const shared = chosen.filter(({ id }) => before.has(id));
  if (chosen.length === 0) return [];
  if (shared.length === 0) return [`${name}: ${show(chosen)}`];
  const then = shared.map((row) => ({ ...row, rank: before.get(row.id) || null }));
  return [
    `${name}: ${show(chosen)}`,
    `  the ${shared.length} shared cases: ${show(then)} before, ${show(shared)} now`,
  ];
};
const summary = [
  "| Case | Before | Rank | Result |",
  "| --- | --- | --- | --- |",
  ...rows.map(lineOf),
  "",
  `Compared with: ${since}`,
  ...totals("All", () => true),
  ...totals("Tuning", (row) => !row.heldOut),
  ...totals("Held out", (row) => row.heldOut),
].join("\n");

if (flags.record) {
  const { first, top5, of, mrr } = scoreOf(rows);
  await recordScore({
    eval: "find",
    passed: `${rows.filter(({ passed }) => passed).length}/${rows.length}`,
    first: `${first}/${of}`,
    top5: `${top5}/${of}`,
    mrr: Number(mrr.toFixed(3)),
    failed: rows.flatMap(({ id, passed }) => (passed ? [] : [id])),
    cases: Object.fromEntries(rows.map(({ id, rank }) => [id, rank ?? 0])),
  });
}
await mkdir(out, { recursive: true });
await Bun.write(join(out, "results.json"), JSON.stringify(rows, null, 2));
await Bun.write(join(out, "summary.md"), `${summary}\n`);
console.log(summary);
process.exit(rows.some((row) => !row.passed && !row.open) ? 1 : 0);
