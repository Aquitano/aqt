import type { FindQuery } from "@aqt/turnstash-api";

export interface FindCase {
  readonly id: string;
  /** A miss we live with for now. */
  readonly open?: true;
  readonly from: string;
  /** Tune on the one half and check the result on the other. */
  readonly heldOut?: true;
  readonly query: string;
  readonly filter?: Omit<FindQuery, "query">;
  /** The session with the answer, or null when nothing may match. */
  readonly session: string | null;
  /** It is one of the first this many hits, 5 unless it says otherwise, as an agent sees 5. */
  readonly within?: number;
  readonly source?: string;
  readonly excerpt?: string;
  readonly absent?: ReadonlyArray<string>;
}

/** Ordinary questions the owner asked a coding agent, with other names and facts. */
const asked = "Kinds of real questions";
const review = "Review of #288";

export const findCases: ReadonlyArray<FindCase> = [
  {
    id: "whole-question",
    from: "First version of find, which wanted every word",
    query:
      "The label printer was offline again after a restart. What did we do about it last time?",
    session: "printer-offline",
    within: 1,
  },
  {
    id: "words-nobody-said",
    from: "First version of find, which wanted every word",
    heldOut: true,
    query: "printer spooler driver cups systemd offline",
    session: "printer-offline",
    within: 1,
  },
  {
    id: "prose-over-commands",
    from: "Real searches: paths in commands outranked the reply",
    query: "Why did the parallel kiln builds take so long?",
    session: "kiln-build",
    within: 1,
  },
  {
    id: "error-in-failed-output",
    from: "Real searches: logs that mention an error hid the failure",
    query: "ETIDEGATE: gate 7 did not answer",
    session: "tide-timeout",
    within: 1,
    source: "failed output",
    absent: ["tide-green-1", "tide-green-2", "tide-green-3"],
  },
  {
    id: "error-in-successful-output",
    from: `${review}: \`build | tail\` succeeds`,
    query: "error TS2741: Property 'weft' is missing",
    session: "loom-build",
    within: 1,
    source: "output",
    absent: ["loom-lookup"],
  },
  {
    id: "path-of-another-machine",
    from: `${review}: backslashes glued a path into one word`,
    query: "C:\\Users\\me\\heddle\\Shuttle.ts",
    session: "loom-build",
    within: 1,
  },
  {
    id: "one-hit-per-family",
    from: "Real searches: forks and subagents filled the answer",
    query: "sprocket exporter",
    filter: { limit: 3 },
    session: "sprocket-paint",
    within: 3,
  },
  {
    id: "asking-session-left-out",
    from: "Real searches: the session that asks matched best",
    query: "sprocket exporter empty files",
    filter: { asking: "unknown sprocket-worker-1" },
    session: "sprocket-paint",
    absent: ["sprocket", "sprocket-fork", "sprocket-worker-1", "sprocket-worker-2"],
  },
  {
    id: "word-of-an-identifier",
    from: "Tokenizer choice",
    query: "harvest plan parser",
    session: "identifier",
    within: 1,
  },
  {
    id: "project-filter",
    from: "A filter takes part of the path",
    query: "glaze recipes builds",
    filter: { project: "kiln\\build" },
    session: "kiln-build",
    within: 1,
    absent: ["kiln-listing", "kiln-opening", "kiln-reading"],
  },
  {
    id: "flag-on-a-shortcut",
    from: asked,
    query:
      "My browser keeps freezing when maximized. Didn't we already put some flag on the shortcut for that?",
    session: "browser-hang",
  },
  {
    id: "allow-all-rule",
    from: asked,
    heldOut: true,
    query:
      "Can the build server reach everything on my VPN? Didn't we find an allow-all rule once?",
    session: "vpn-grants",
  },
  {
    id: "odd-links",
    from: asked,
    query:
      "The walker had something odd with relative links under a Windows junction. What was that?",
    session: "junction-walker",
  },
  {
    id: "red-on-two-systems",
    from: asked,
    heldOut: true,
    query:
      "CI failed on Windows and macOS with 'is outside the repo' but Linux passed. We had that already, what was it?",
    session: "outside-repo",
  },
  {
    id: "camera-lag",
    from: asked,
    query:
      "The camera lags behind moving trains. Is that lag compensation, or did we solve this before?",
    session: "camera-trails",
  },
  {
    id: "removed-plugin",
    from: asked,
    heldOut: true,
    query:
      "The packaged build failed after an engine upgrade, something about a plugin we removed. What was it?",
    session: "engine-upgrade",
  },
  {
    id: "colour-per-lamp",
    from: asked,
    query: "How did we make the lens a different colour per lamp?",
    session: "lens-tint",
  },
  {
    id: "old-theme",
    from: asked,
    heldOut: true,
    query: "I applied a theme and it kept showing the old one. What was the cause last time?",
    session: "theme-twice",
  },
  {
    id: "missing-tiles",
    from: asked,
    query: "Tiles were disappearing after moving to the new launcher. How did we fix that?",
    session: "tiles-invisible",
  },
  {
    id: "config-default",
    from: asked,
    heldOut: true,
    query: "The sprinkler only waters one bed. Didn't we have a config default problem there?",
    session: "sprinkler-default",
  },
  {
    id: "which-limit",
    from: asked,
    query:
      "We limited the Go tests on the dev box because it got overloaded. What did we set it to?",
    session: "go-parallel",
  },
  {
    id: "which-test",
    from: `${asked}: the output says "--- FAIL:" and "denied", which find did not take for an error`,
    heldOut: true,
    query:
      "We've seen 'TempDir RemoveAll cleanup: unlinkat ... node.exe' in a Windows test before. Which test was it?",
    session: "unlink-running",
    source: "output",
    excerpt: "TestPluginExitCodeIsKept",
  },
  {
    id: "reproduced-or-not",
    from: asked,
    query: "Did we ever actually reproduce a deadlock when retiring a ledger?",
    session: "retire-deadlock",
  },
  {
    id: "index-lock",
    from: asked,
    heldOut: true,
    query:
      "git said index.lock exists and no commit went through. What did we do about it last time?",
    session: "index-lock",
  },
  {
    id: "german",
    from: asked,
    query: "Wieso lief der Messdienst nach einem Neustart nicht mehr? Das hatten wir doch schon.",
    session: "dienst-netzwerk",
  },
  {
    id: "umlaut-from-a-mac",
    from: "T3 Code #50292: accents a Mac writes as two characters",
    heldOut: true,
    query: "Pru\u0308fu\u0308bersicht.pdf",
    session: "uebersicht-export",
    within: 1,
  },
  {
    id: "asked-often-answered-once",
    from: "Real searches: a session that asks the same question matches best",
    query: "Why does the beacon drop its connection every night? Didn't we fix that?",
    session: "beacon-answer",
  },
  {
    id: "latest-decision",
    from: asked,
    heldOut: true,
    query: "Where did we decide to keep the parcel sessions?",
    session: "store-later",
  },
  {
    id: "named-by-its-project",
    open: true,
    from: "T3 Code #62632: people name the project",
    query: "How did we fix the crash on start in lantern?",
    session: "lantern-crash",
    within: 1,
  },
  {
    id: "project-name-alone",
    open: true,
    from: "T3 Code #62632: people name the project",
    heldOut: true,
    query: "lantern crash",
    session: "lantern-crash",
    within: 1,
  },
  {
    id: "answer-in-another-project",
    from: "Overcorrection: a project's own sessions must not bury the one that answers",
    query: "Why did the shelf sync skip photos?",
    session: "phone-photos",
    within: 1,
  },
  {
    id: "contraction",
    from: 'Review of #290: "didn\'t" counted as a telling word',
    query: "Didn't the gate sensor drift?",
    session: "gate-sensor",
    within: 1,
  },
  {
    id: "folder-is-no-project",
    from: 'Review of #290: "code" preferred every project in a folder named Code',
    heldOut: true,
    query: "Why did the access code not work?",
    session: "locker-code",
    within: 1,
  },
  {
    id: "exact-file-name",
    from: "Review of #290: word stems tied settings.ts with setting.ts",
    query: "settings.ts",
    session: "settings-file",
    within: 1,
  },
  {
    id: "exact-function-name",
    from: "Review of #290: word stems tied loadUser with loadUsers and loading users",
    heldOut: true,
    query: "loadUser",
    session: "load-user",
    within: 1,
  },
  {
    id: "exact-name-only",
    from: "Review of #290: word stems matched prose",
    query: "parseHarvestPlan",
    session: "identifier",
    within: 1,
    absent: ["harvest-prose"],
  },
  {
    id: "exact-constant",
    from: "Tokenizer choice",
    query: "MAX_RETRY_BUDGET",
    session: "retry-constant",
    within: 1,
  },
  {
    id: "words-of-a-constant",
    from: "Tokenizer choice",
    heldOut: true,
    query: "retry budget of uploads",
    session: "retry-constant",
  },
  {
    id: "command-line-flag",
    from: "Tokenizer choice",
    query: "--max-old-space-size",
    session: "heap-flag",
    within: 1,
  },
  {
    id: "port-number",
    from: asked,
    heldOut: true,
    query: "EADDRINUSE: address already in use :::8000",
    session: "port-taken",
    within: 1,
  },
  {
    id: "version-number",
    from: asked,
    query: "Which renderer version did we need, 0.9.2 or 0.9.3?",
    session: "tiles-invisible",
  },
  {
    id: "subagent-knows",
    from: "Real searches: only a subagent saw the answer",
    heldOut: true,
    query: "gate mutex released before the flag race",
    session: "orchard-gate-review",
    within: 1,
  },
  {
    id: "machine-filter",
    from: "A filter picks the machine",
    query: "nightly backup",
    session: "backup-desk",
    within: 1,
    filter: { machine: "desk" },
    absent: ["backup-laptop"],
  },
  {
    id: "since-filter",
    from: "A filter picks the time",
    heldOut: true,
    query: "parcel sessions decided",
    session: "store-later",
    within: 1,
    filter: { since: "2026-08-01" },
    absent: ["store-first"],
  },
  {
    id: "other-verb-form",
    from: "Words are not reduced to their stem",
    query: "importer crash on parsed invoice",
    session: "crash-verb",
  },
  {
    id: "curly-apostrophe",
    from: "T3 Code #36832: curly apostrophes dropped a word",
    heldOut: true,
    query: "Didn’t the lamp’s lens get its own material?",
    session: "lens-tint",
  },
  {
    id: "two-japanese-characters",
    open: true,
    from: "T3 Code #59700: short words without spaces",
    query: "灯台",
    session: "lighthouse-japanese",
    within: 1,
  },
  {
    id: "nothing-to-find",
    from: asked,
    heldOut: true,
    query: "zeppelin hangar mooring",
    session: null,
  },
  {
    id: "whole-trace",
    from: `${review}: only the first 24 words count`,
    query: [
      "Error: something went wrong",
      ...[
        "runTask",
        "nextTask",
        "processTicks",
        "loadPage",
        "renderPage",
        "openStream",
        "readChunk",
      ].map((name) => `    at ${name} (/srv/app/dist/chunk.js:1:20)`),
      "  cause: PDF font Quillon-Regular has no glyph table",
    ].join("\n"),
    session: "trace",
    within: 1,
  },
];
