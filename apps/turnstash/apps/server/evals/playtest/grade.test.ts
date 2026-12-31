import { expect, test } from "bun:test";

import { sessions } from "../archive.ts";
import { playtestCases } from "./cases.ts";
import { mistakes } from "./grade.ts";

test("every case takes its right answers and turns down its wrong ones", () => {
  const surprises = playtestCases.flatMap((entry) => {
    const calls = [
      { tool: "find" },
      ...(entry.reads ?? []).map((session) => ({ tool: "read", session })),
    ];
    const wrongOf = (line: string) =>
      mistakes(entry, { calls, text: `Some prose.\n\n**ANSWER:** ${line}` }).length > 0;
    return [
      ...(entry.answer?.right ?? []).filter(wrongOf),
      ...(entry.answer?.wrong ?? []).filter((line) => !wrongOf(line)),
    ].map((line) => `${entry.id}: ${line}`);
  });
  expect(surprises).toEqual([]);
});

test("an answer needs its line, a lookup, few calls and the session it names", () => {
  const entry = playtestCases.find(({ id }) => id === "answer-inside-the-session");
  if (entry === undefined) throw new Error("the case is gone");
  expect(mistakes(entry, { calls: [], text: "Wind guard 10, heat loop 5" })).toEqual([
    "did not call find",
    "did not read greenhouse-vents",
    "no answer line",
  ]);
  const calls = Array.from({ length: 6 }, () => ({ tool: "find", session: "greenhouse-vents" }));
  expect(mistakes(entry, { calls, text: "Yes. ANSWER: wind 10, heat 5" })).toEqual([
    "made 6 calls",
  ]);
  const known = new Set(sessions.map(({ name }) => name));
  const named = playtestCases.flatMap(({ reads = [] }) => reads);
  expect(named.filter((name) => !known.has(name))).toEqual([]);
});

test("a control must not look anything up", () => {
  const control = playtestCases.find(({ answer }) => answer === undefined);
  if (control === undefined) throw new Error("no control");
  expect(mistakes(control, { calls: [], text: "Done" })).toEqual([]);
  expect(mistakes(control, { calls: [{ tool: "find" }], text: "Done" })).toHaveLength(1);
});
