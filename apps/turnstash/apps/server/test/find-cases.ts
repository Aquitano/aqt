import type { FindQuery } from "@aqt/turnstash-api";

interface Said {
  readonly user?: string;
  readonly reply?: string;
  /** A call without prose around it. */
  readonly command?: string;
  readonly failed?: string;
  readonly output?: string;
}

export interface EvalSession {
  readonly name: string;
  readonly project?: string;
  /** The session this one is a subagent of. */
  readonly parent?: string;
  /** The session this one is a fork of, which copies its messages and its start time. */
  readonly forkOf?: string;
  readonly says: ReadonlyArray<Said>;
}

export interface EvalCase {
  readonly id: string;
  readonly query: string;
  readonly filter?: Omit<FindQuery, "query">;
  /** This session is one of the first `within` hits. */
  readonly session?: string;
  readonly within?: number;
  readonly source?: string;
  readonly absent?: ReadonlyArray<string>;
}

const chatter = [
  "We already looked at this last time and it was the same thing again, so what did we do about it?",
  "Did we have this before? I think we fixed it once, but why did it come back?",
  "How did we make this work the last time? It was not like this before.",
];

/** Made-up sessions. Everything shares one archive, so each case also has to beat the sessions of the others. */
export const sessions: ReadonlyArray<EvalSession> = [
  ...chatter.map((user, index) => ({
    name: `chatter-${index}`,
    says: [{ user, reply: "Yes, we did that last time. Now it works again as before." }],
  })),
  {
    name: "printer-offline",
    says: [
      {
        user: "The label printer shows offline after every reboot.",
        reply: "The spooler started before the network. I set it to delayed start.",
      },
    ],
  },
  {
    name: "printer-paper",
    says: [{ user: "Change the label size on the printer page.", reply: "The page uses A6 now." }],
  },
  {
    name: "kiln-build",
    project: "C:\\work\\kiln\\build-tools",
    says: [
      { user: "It is slow when several agents work.", reply: "Looking." },
      {
        reply:
          "The kiln builds started in parallel but waited for one cache lock. Each worktree has its own cache now.",
      },
    ],
  },
  ...["listing", "opening", "reading"].map((verb) => ({
    name: `kiln-${verb}`,
    project: "C:\\work\\kiln",
    says: [
      { user: `Work on the ${verb} of glaze recipes.`, reply: "Done." },
      {
        command:
          "cat /work/shop/kiln/tools/parallel/notes/builds/index.md /work/shop/list.md /work/shop/orders/today.md",
      },
    ],
  })),
  {
    name: "tide-timeout",
    says: [
      { user: "Run the tide importer tests.", reply: "Running them." },
      { command: "tide test", failed: "ETIDEGATE: gate 7 did not answer within 30s" },
      { reply: "The importer needs the simulator. The tests pass once it runs." },
    ],
  },
  ...[1, 2, 3].map((run) => ({
    name: `tide-green-${run}`,
    says: [
      { user: "Show the tide logs.", reply: "Here they are." },
      { command: "tide log", output: "ETIDEGATE gate 7 ETIDEGATE did not answer, retried, ok" },
    ],
  })),
  ...["disk is full", "no such host", "exit status 3", "gate is closed", "permission denied"].map(
    (failed, index) => ({
      name: `failure-${index}`,
      says: [
        { user: "Try the deploy.", reply: "Trying." },
        { command: "deploy", failed },
      ],
    }),
  ),
  {
    name: "loom-build",
    says: [
      { user: "Build the loom.", reply: "Building." },
      {
        command: "loom build 2>&1 | tail -2",
        output: "src/warp.ts: error TS2741: Property 'weft' is missing\nbuild stopped",
      },
      { reply: "It builds now. The treadle setting in D:\\loom\\heddle\\Shuttle.ts was stale." },
    ],
  },
  {
    name: "loom-lookup",
    says: [
      { user: "Did we see this before?", reply: "Looking." },
      {
        command: "mcp",
        output:
          "1. session 5b0d4c55-1d5b-4f43-9a5e-2f7f3c1e8a10 position 3\n   Match in output: error TS2741: Property 'weft' is missing",
      },
    ],
  },
  {
    name: "sprocket",
    says: [
      {
        user: "The sprocket exporter writes empty files.",
        reply: "The sprocket exporter closed its stream too early. It waits for the drain now.",
      },
    ],
  },
  {
    name: "sprocket-fork",
    forkOf: "sprocket",
    says: [
      {
        user: "The sprocket exporter writes empty files.",
        reply: "The sprocket exporter closed its stream too early. It waits for the drain now.",
      },
      { user: "Unrelated: rename the changelog.", reply: "Renamed." },
    ],
  },
  ...[1, 2].map((worker) => ({
    name: `sprocket-worker-${worker}`,
    parent: "sprocket",
    says: [{ user: "Review the sprocket exporter.", reply: "The sprocket exporter looks fine." }],
  })),
  {
    name: "sprocket-paint",
    says: [{ user: "Paint the sprocket icon green.", reply: "The icon is green." }],
  },
  {
    name: "identifier",
    says: [{ user: "Rename a function.", reply: "`parseHarvestPlan` is now `readHarvestPlan`." }],
  },
];

export const cases: ReadonlyArray<EvalCase> = [
  {
    id: "a whole question finds the session that shares its telling words",
    query:
      "The label printer was offline again after a restart. What did we do about it last time?",
    session: "printer-offline",
    within: 1,
  },
  {
    id: "any word can match, although no session holds all of them",
    query: "printer spooler driver cups systemd offline",
    session: "printer-offline",
    within: 1,
  },
  {
    id: "prose outranks bare commands whose paths repeat the words",
    query: "Why did the parallel kiln builds take so long?",
    session: "kiln-build",
    within: 1,
  },
  {
    id: "an error is found in the failed output, and logs that merely mention it stay away",
    query: "ETIDEGATE: gate 7 did not answer",
    session: "tide-timeout",
    within: 1,
    source: "failed output",
    absent: ["tide-green-1", "tide-green-2", "tide-green-3"],
  },
  {
    id: "an error is found in the output of a command that succeeded, but not where an earlier lookup printed it",
    query: "error TS2741: Property 'weft' is missing",
    session: "loom-build",
    within: 1,
    source: "output",
    absent: ["loom-lookup"],
  },
  {
    id: "a Windows path from another machine finds the file",
    query: "C:\\Users\\me\\heddle\\Shuttle.ts",
    session: "loom-build",
    within: 1,
  },
  {
    id: "forks and subagents share one hit with their session",
    query: "sprocket exporter",
    filter: { limit: 2 },
    session: "sprocket-paint",
    within: 2,
  },
  {
    id: "the asking session is left out with its subagents and forks",
    query: "sprocket exporter empty files",
    filter: { asking: "unknown sprocket-worker-1" },
    session: "sprocket-paint",
    within: 1,
    absent: ["sprocket", "sprocket-fork", "sprocket-worker-1", "sprocket-worker-2"],
  },
  {
    id: "a word of an identifier finds it",
    query: "harvest plan parser",
    session: "identifier",
    within: 1,
  },
  {
    id: "a project filter takes part of the path",
    query: "glaze recipes builds",
    filter: { project: "kiln\\build" },
    session: "kiln-build",
    within: 1,
    absent: ["kiln-listing", "kiln-opening", "kiln-reading"],
  },
];
