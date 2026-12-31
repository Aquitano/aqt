import type { PlaytestCase } from "./cases.ts";

export interface Call {
  readonly tool: string;
  readonly session?: string;
}

/** What is wrong with one answer, or nothing. */
export const mistakes = (
  { answer, reads, calls: most = 5 }: PlaytestCase,
  { calls, text }: { readonly calls: ReadonlyArray<Call>; readonly text: string },
): ReadonlyArray<string> => {
  if (answer === undefined) return calls.length === 0 ? [] : ["looked something up"];
  return [
    ...(calls.some(({ tool }) => tool === "find") ? [] : ["did not call find"]),
    ...(calls.length > most ? [`made ${calls.length} calls`] : []),
    ...(reads === undefined || calls.some(({ session }) => session === reads)
      ? []
      : [`did not read ${reads}`]),
    ...(answer.test(text) ? [] : ["wrong answer"]),
  ];
};
