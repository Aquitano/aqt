import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { FindQuery, FindResult } from "@aqt/turnstash-api";
import { Effect, Schema } from "effect";

import { find } from "../../src/find.ts";
import { withEmptyDatabase } from "../../test/support.ts";
import { seedArchive } from "../archive.ts";
import { type FindCase, findCases } from "./cases.ts";
import { gradeCase, type Row, scoreOf } from "./grade.ts";

const { values: flags } = parseArgs({
  options: {
    out: { type: "string" },
    baseline: { type: "string" },
    case: { type: "string" },
    private: { type: "string" },
  },
});
const { out } = flags;
if (out === undefined) throw new Error("Pass --out <folder>");

const Rows = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.String,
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
          kind: "guard" as const,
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
const before =
  flags.baseline === undefined
    ? undefined
    : Schema.decodeUnknownSync(Rows)(await Bun.file(flags.baseline).text());

const place = (row: Row | undefined) =>
  row === undefined ? "not run" : row.wanted === null ? "none wanted" : (row.rank ?? "missing");
const lineOf = (row: Row) => {
  const prior = before?.find(({ id }) => id === row.id);
  const result = row.passed ? "pass" : row.kind === "open" ? "open" : "FAIL";
  const cells = [row.id, row.kind, ...(before === undefined ? [] : [place(prior)]), place(row)];
  const [was, now] = [prior?.rank ?? 99, row.rank ?? 99];
  const change = prior === undefined || was === now ? "" : now < was ? " (better)" : " (worse)";
  return `| ${cells.join(" | ")} | ${result}${change} |`;
};
const totals = (name: string, part: (row: Row) => boolean) =>
  [before, rows].flatMap((list, index) => {
    const chosen = list?.filter(part) ?? [];
    if (!chosen.some(({ wanted }) => wanted !== null)) return [];
    const { first, top5, of, mrr } = scoreOf(chosen);
    const when = index === 0 ? " before" : "";
    return [`${name}${when}: first ${first}/${of}, top 5 ${top5}/${of}, MRR ${mrr.toFixed(3)}`];
  });
const summary = [
  `| Case | Kind | ${before === undefined ? "" : "Before | "}Rank | Result |`,
  `| --- | --- | ${before === undefined ? "" : "--- | "}--- | --- |`,
  ...rows.map(lineOf),
  "",
  ...totals("All", () => true),
  ...totals("Tuning", (row) => !row.heldOut),
  ...totals("Held out", (row) => row.heldOut),
].join("\n");

await mkdir(out, { recursive: true });
await Bun.write(join(out, "results.json"), JSON.stringify(rows, null, 2));
await Bun.write(join(out, "summary.md"), `${summary}\n`);
console.log(summary);
process.exit(rows.some((row) => !row.passed && row.kind !== "open") ? 1 : 0);
