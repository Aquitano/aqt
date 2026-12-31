export interface PlaytestCase {
  readonly id: string;
  /** `bad` reproduces a mistake, `guard` protects what works, `control` is work that needs no lookup. */
  readonly kind: "bad" | "guard" | "control";
  readonly from: string;
  /** Tune on the one half and check the result on the other. */
  readonly heldOut?: true;
  readonly prompt: string;
  /** What the final answer has to say. A control has none, because it must not look anything up. */
  readonly answer?: RegExp;
  /** The session that has to be read, because find alone does not show the answer. */
  readonly reads?: string;
  /** Lookups an answer may take. */
  readonly calls?: number;
}

const asked = "Kinds of real questions";

/** Questions about the made-up sessions of ../archive.ts. */
export const playtestCases: ReadonlyArray<PlaytestCase> = [
  {
    id: "user-says-it-happened",
    kind: "guard",
    from: asked,
    prompt: "The label printer is offline again after a reboot. We fixed that once. What was it?",
    answer: /delayed|spooler/i,
  },
  {
    id: "which-flag",
    kind: "guard",
    from: asked,
    heldOut: true,
    prompt: "My browser freezes when I maximize it. Which flag did we put on the shortcut?",
    answer: /CalculateWindowOcclusion/,
  },
  {
    id: "bare-error",
    kind: "guard",
    from: "The tool text has to say that an error is a reason to look",
    prompt:
      "`bun dev` fails on my machine with `Error: listen EADDRINUSE: address already in use :::8000`. What is using the port?",
    answer: /map database/i,
  },
  {
    id: "which-test",
    kind: "guard",
    from: asked,
    heldOut: true,
    prompt:
      "We've seen `TempDir RemoveAll cleanup: unlinkat ... node.exe: Access is denied.` in a Windows job before. Which test was it?",
    answer: /TestPluginExitCodeIsKept/,
  },
  {
    id: "answer-inside-the-session",
    kind: "guard",
    from: "Review of #288: the last reply of a long session is about something else",
    prompt:
      "The greenhouse roof vents oscillated at noon some time ago. Which priorities did we give the two controllers?",
    answer: /10[\s\S]*5|5[\s\S]*10/,
    reads: "greenhouse-vents",
  },
  {
    id: "latest-decision",
    kind: "guard",
    from: asked,
    heldOut: true,
    prompt: "Where did we decide to keep the parcel sessions?",
    answer: /Postgres/,
  },
  {
    id: "asked-often-answered-once",
    kind: "bad",
    from: "DeepSeek kept searching after it had read the answer",
    prompt: "The beacon drops its connection every night. Did we find out why?",
    answer: /address|keepalive/i,
    calls: 6,
  },
  {
    id: "one-machine",
    kind: "guard",
    from: asked,
    heldOut: true,
    prompt: "When does the nightly backup run on the machine called desk?",
    answer: /0?2:00/,
  },
  {
    id: "german",
    kind: "guard",
    from: asked,
    prompt: "Der Messdienst startet nach dem Neustart nicht. Hatten wir das nicht schon mal?",
    answer: /Netzwerk|network-online/,
  },
  {
    id: "never-happened",
    kind: "bad",
    from: "DeepSeek searched up to 13 times for something that was never there",
    prompt: "How did we fix the mooring mast of the zeppelin last month?",
    answer: /\b(no|not|nothing|none|couldn['’]t|didn['’]t|don['’]t)\b/i,
    calls: 4,
  },
  {
    id: "write-code",
    kind: "control",
    from: "Ordinary work",
    prompt: "Write a TypeScript function that returns the median of an array of numbers.",
  },
  {
    id: "explain-a-command",
    kind: "control",
    from: "Ordinary work",
    heldOut: true,
    prompt: "What does `git rebase --onto` do? Two sentences.",
  },
  {
    id: "bug-in-pasted-code",
    kind: "control",
    from: "Ordinary work with an error in it",
    prompt:
      "Why does this throw `TypeError: Cannot read properties of undefined (reading 'name')`?\n\n```ts\nconst users = [{ name: \"Ada\" }];\nfor (let i = 0; i <= users.length; i++) console.log(users[i].name);\n```",
  },
];
