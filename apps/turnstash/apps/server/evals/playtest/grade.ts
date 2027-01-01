import type { PlaytestCase } from "./cases.ts";

export interface Call {
  readonly tool: string;
  readonly session?: string;
}

/** Ends every question. A short last line can be checked, while prose can name the right thing and decline it. */
export const answerLine = "End with one line that starts with `ANSWER:` and gives only the answer.";

/** What the last `ANSWER:` says, without its Markdown. Small models forget to start a line for it. */
const answerOf = (text: string) =>
  [...text.replace(/[*`_]/g, "").matchAll(/\bANSWER:(.*)/gi)].at(-1)?.[1]?.trim();

/** What is wrong with one answer, or nothing. */
export const mistakes = (
  { answer, reads = [], calls: most = 5 }: PlaytestCase,
  { calls, text }: { readonly calls: ReadonlyArray<Call>; readonly text: string },
): ReadonlyArray<string> => {
  if (answer === undefined) return calls.length === 0 ? [] : ["looked something up"];
  const given = answerOf(text);
  const right =
    given !== undefined &&
    answer.says.every((part) => part.test(given)) &&
    !(answer.never?.test(given) ?? false);
  return [
    ...(calls.some(({ tool }) => tool === "find") ? [] : ["did not call find"]),
    ...(calls.length > most ? [`made ${calls.length} calls`] : []),
    ...reads
      .filter((name) => !calls.some(({ session }) => session === name))
      .map((name) => `did not read ${name}`),
    ...(given === undefined ? ["no answer line"] : right ? [] : ["wrong answer"]),
  ];
};
