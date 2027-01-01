import { eq } from "drizzle-orm";
import { Effect } from "effect";

import { Db } from "../src/db/client.ts";
import { conversationMachines, machines } from "../src/db/schema.ts";
import {
  insertConversations,
  insertMachines,
  insertMessages,
  insertTools,
  machineA,
  machineB,
} from "../test/support.ts";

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
  /** The laptop, unless it says otherwise. */
  readonly machine?: "desk";
  /** When it began. Sessions without one began minutes apart on one day. */
  readonly day?: string;
  readonly says: ReadonlyArray<Said>;
}

const chat = (name: string, said: Said, fields: Pick<EvalSession, "day"> = {}): EvalSession => ({
  name,
  ...fields,
  says: [said],
});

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

  // Below, each group is one session that holds an answer and others that share words with its question.
  chat("browser-hang", {
    user: "The browser hangs for seconds as soon as I maximize the window.",
    reply:
      "I added `--disable-features=CalculateWindowOcclusion` to the taskbar shortcut. It has not hung since.",
  }),
  chat("browser-hotkey", {
    user: "Add a keyboard shortcut that opens the preview in my browser.",
    reply: "Ctrl+Shift+P opens the browser preview now. The shortcut is listed in the help.",
  }),
  chat("window-flag", {
    user: "Which flag starts the app with a maximized window?",
    reply: "`--maximized`. The flag is ignored when the last size was saved.",
  }),
  chat("vpn-grants", {
    user: "Which machines can the build server reach over the VPN?",
    reply:
      "All of them: the policy still had the default allow-all rule. I replaced it with a grant for tagged nodes and probed both sides.",
  }),
  chat("vpn-names", {
    user: "Names do not resolve over the VPN.",
    reply: "The laptop kept its old resolver. It works after a restart of the VPN client.",
  }),
  chat("build-server-port", {
    user: "I cannot reach the build server.",
    reply: "Its firewall had no rule for port 22. SSH works again.",
  }),
  chat("junction-walker", {
    user: "The walker skips files below a junction.",
    reply:
      "Windows resolves a relative link below a junction against the typed path, but the walker treated the junction like a symlink. It asks the file system now.",
  }),
  chat("doc-links", {
    user: "Relative links in the docs are broken.",
    reply: "The relative links miss the version folder. I made them absolute.",
  }),
  {
    name: "outside-repo",
    says: [
      { user: "The Windows and macOS jobs are red.", reply: "Reading the log." },
      { command: "sync check", failed: "error: assets/logo.svg is outside the repo" },
      {
        reply:
          "The temp folder of those runners is itself behind a link, so a source that does not exist yet resolved to another root. The check resolves the part of the path that exists first.",
      },
    ],
  },
  chat("notes-outside", {
    user: "Keep my notes outside the repo.",
    reply: "The notes are in `~/notes` now, outside the repo, and the Linux job passed.",
  }),
  chat("ci-cache", {
    user: "Why is CI slow on Windows and macOS?",
    reply: "Both restore the cache twice. CI takes four minutes there now, as on Linux.",
  }),
  chat("camera-trails", {
    user: "The camera trails behind the train when it moves.",
    reply:
      "That is not latency. The camera closed only a fraction of the angle each frame. It eases in for 0.2 s and then follows the interpolated position.",
  }),
  chat("train-rewind", {
    user: "Add lag compensation for signals.",
    reply:
      "The server rewinds moving trains by the player's latency before it checks a signal. Lag compensation is capped at 200 ms.",
  }),
  chat("engine-upgrade", {
    user: "Packaging fails since engine 5.9.",
    reply:
      "We had removed the ToolRegistry plugin to keep the debug server out of the release. Engine 5.9 packs files that need it, so it is back and only the debug server is off.",
  }),
  chat("plugin-list", {
    user: "List the plugins we use.",
    reply: "There are 14 plugins. Three were removed from the packaged build last month.",
  }),
  chat("lens-tint", {
    user: "Every lamp should have a lens in its own colour.",
    reply:
      "`M_LampLens` has a `LensTint` parameter now, and each lamp has its own material instance. `import_lamps.py` sets both.",
  }),
  chat("lamp-colour", {
    user: "Change the colour of the lamp icon.",
    reply: "The lamp icon has the accent colour.",
  }),
  chat("theme-twice", {
    user: "I applied the graphite theme and still see the old colours.",
    reply:
      "Two themes had the same id and the older local one won. The new one has an id of its own.",
  }),
  chat("theme-export", {
    user: "Export my theme.",
    reply: "The theme is in `graphite.json`. Apply it with the theme picker.",
  }),
  chat("tiles-invisible", {
    user: "Tiles are invisible since I use the new launcher.",
    reply: "The launcher ships renderer 0.9.2. Tiles are back with renderer 0.9.3-beta.1.",
  }),
  chat("renderer-082", {
    user: "Update the renderer.",
    reply: "The renderer went from 0.8.1 to 0.8.2. The launcher needed no change.",
  }),
  chat("sprinkler-default", {
    user: "The sprinkler waters one bed, although the default is four.",
    reply:
      "The getter passed its own fallback of 1, which hid the bundled defaults. Startup copies the bundled defaults into memory now.",
  }),
  chat("sprinkler-paint", {
    user: "Rename the sprinkler beds.",
    reply: "The sprinkler beds are named after their herbs. The config is unchanged.",
  }),
  {
    name: "go-parallel",
    says: [
      { user: "Go tests bring the dev box down.", reply: "Load is at 96." },
      { command: "go env -w GOFLAGS=-p=2" },
      { reply: "Two test binaries run at a time now. Load stays near 3." },
    ],
  },
  chat("go-timeout", {
    user: "Raise the limit of the Go tests.",
    reply: "The Go tests time out after 20 minutes now instead of 10.",
  }),
  {
    name: "unlink-running",
    says: [
      { user: "The Windows job is red again.", reply: "Looking at the last failure." },
      {
        command: "gh run view --log-failed | tail -20",
        output:
          "--- FAIL: TestPluginExitCodeIsKept (3.11s)\n    testing.go:1267: TempDir RemoveAll cleanup: unlinkat C:\\Users\\runner\\AppData\\Local\\Temp\\TestPluginExitCodeIsKept318\\002\\node.exe: Access is denied.",
      },
      { reply: "The child still ran when the test ended. The test waits for it now." },
    ],
  },
  chat("node-upgrade", {
    user: "Which node.exe does Windows start?",
    reply: "The one in the tools folder. The old node.exe in Temp is gone after a cleanup.",
  }),
  {
    name: "retire-deadlock",
    says: [
      { user: "Can retiring a ledger deadlock with a rebuild?", reply: "I wrote a scratch test." },
      { command: "bun test scratch/retire.test.ts", failed: "ERROR: 40P01 deadlock detected" },
      {
        reply:
          "Yes, reproduced: the rebuild and the retire take the two rows in opposite order, and the retire is killed.",
      },
    ],
  },
  chat("ledger-lock", {
    user: "Explain how a deadlock happens.",
    reply: "Two transactions each hold a row the other one waits for. Postgres ends one of them.",
  }),
  {
    name: "index-lock",
    says: [
      { user: "Commit this.", reply: "Committing." },
      {
        command: "git commit -m wip",
        failed: "fatal: Unable to create '/work/shop/.git/index.lock': File exists.",
      },
      {
        reply:
          "Another agent's git process held the lock, so I waited until it was gone and committed. I did not delete the file.",
      },
    ],
  },
  chat("lockfile", {
    user: "Commit the lock file.",
    reply: "The lock file is committed. Git ignored it because of an old rule.",
  }),
  chat("dienst-netzwerk", {
    user: "Der Messdienst startet nach dem Neustart nicht.",
    reply:
      "Der Dienst startete vor dem Netzwerk und gab nach drei Versuchen auf. Er wartet jetzt auf `network-online.target`.",
  }),
  chat("dienst-farbe", {
    user: "Zeig den Messdienst in der Übersicht grün an.",
    reply: "Der Dienst ist jetzt grün, solange er läuft.",
  }),
  chat("uebersicht-export", {
    user: "Exportiere die Prüfübersicht.",
    reply: "Die Datei Prüfübersicht.pdf liegt im Ordner Ablage.",
  }),
  // Asked again and again, answered once.
  ...[1, 2, 3].map((time) =>
    chat(`beacon-asked-${time}`, {
      user: "Why does the beacon drop its connection every night? Did we not fix the beacon connection?",
      reply: "I found nothing about it.",
    }),
  ),
  chat("beacon-answer", {
    user: "Look into the beacon.",
    reply:
      "The router renews its address at night and the beacon keeps the dead connection open. A keepalive of 30 seconds drops and reopens it.",
  }),
  chat(
    "store-first",
    {
      user: "Where do we keep the parcel sessions?",
      reply: "Decided: parcel sessions stay in Redis, because the store is already there.",
    },
    { day: "2026-05-04" },
  ),
  chat(
    "store-later",
    {
      user: "Move the parcel sessions.",
      reply: "Decided: parcel sessions live in Postgres from now on. Redis is gone.",
    },
    { day: "2026-08-17" },
  ),
  // The user names the project, the session never does.
  {
    name: "lantern-crash",
    project: "C:\\work\\lantern",
    says: [
      {
        user: "It crashes on start.",
        reply: "The cache folder was missing on a fresh install. It is created on start now.",
      },
    ],
  },
  ...["harbour", "orchard", "meadow"].map((project) => ({
    name: `${project}-crash`,
    project: `C:\\work\\${project}`,
    says: [
      {
        user: "It crashes on start.",
        reply: "A crash on start came from a bad config file. The start fails with a message now.",
      },
    ],
  })),
  // A project of that name has many sessions, but another one holds the answer.
  ...["albums", "frames", "captions", "borders"].map((part) => ({
    name: `shelf-${part}`,
    project: "C:\\work\\shelf",
    says: [{ user: `Change the ${part} of the photos.`, reply: `The ${part} are new.` }],
  })),
  {
    name: "phone-photos",
    project: "C:\\work\\phone",
    says: [
      {
        user: "Photos from my phone are missing on the shelf.",
        reply: "The shelf sync skipped photos over 50 MB. The limit is 500 MB now.",
      },
    ],
  },
  chat("gate-sensor", {
    user: "The readings are too high.",
    reply: "The gate sensor had drifted by 3 mm. It is calibrated again.",
  }),
  chat("sensor-paint", {
    user: "Is the paint a problem for the sensor?",
    reply: "It didn't matter for the sensor, and it didn't matter for the cable.",
  }),
  // "code" is a folder that many projects are in.
  {
    name: "locker-code",
    project: "D:\\work\\locker",
    says: [
      {
        user: "The locker does not open.",
        reply: "The access code had expired. A new code is sent every Monday.",
      },
    ],
  },
  {
    name: "mill-access",
    project: "C:\\Users\\me\\Code\\mill",
    says: [
      {
        user: "Who has access to the mill?",
        reply: "Access is for members. The access list has a code per member.",
      },
    ],
  },
  // An exact name between sessions with other forms of it, so that no order of ties can hide them.
  chat("setting-file", {
    user: "Where is the size set?",
    reply: "It is in `setting.ts`, next to the colour.",
  }),
  chat("settings-file", {
    user: "Where is the colour set?",
    reply: "It is in `settings.ts`, next to the size.",
  }),
  chat("setting-moved", {
    user: "Where is the font set?",
    reply: "It is in `setting.ts`, below the colour.",
  }),
  chat("load-users", {
    user: "The member list is slow.",
    reply: "`loadUsers` was slow. It is fast now.",
  }),
  chat("load-user", {
    user: "The profile page is empty.",
    reply: "`loadUser` was broken. It works now.",
  }),
  chat("loading-users", {
    user: "Show a spinner.",
    reply: "It spins while loading users now.",
  }),
  chat("harvest-prose", {
    user: "Sum up the meeting.",
    reply: "We parsed harvest planning into three steps and read harvest plans aloud.",
  }),
  // A value that changed twice. The last change does not call it a limit.
  chat(
    "pump-limit",
    {
      user: "Set a pressure limit for the pond pump.",
      reply: "The pressure limit of the pond pump is 6 bar now.",
    },
    { day: "2026-07-04" },
  ),
  chat(
    "pump-raised",
    {
      user: "The fountain is too low. Raise the pressure limit of the pond pump.",
      reply: "The pressure limit of the pond pump is 9 bar now. The fountain reaches 3 metres.",
    },
    { day: "2026-08-02" },
  ),
  chat(
    "pump-seal",
    {
      user: "The pond pump leaks since the last change.",
      reply: "The seal does not hold 9 bar. I set the pump back to 7 bar, and it is dry.",
    },
    { day: "2026-08-19" },
  ),
  // Neither session has the whole answer.
  chat("mower-front", {
    user: "How long does the mower need for the front lawn?",
    reply: "The mower cuts the front lawn in 35 minutes. Then it drives to the back lawn.",
  }),
  chat("mower-back", {
    user: "The mower misses the edge of the back lawn.",
    reply: "It cuts the edge too now. The mower needs 50 minutes for the back lawn that way.",
  }),
  // The first fix has all the words of the question and did not last.
  chat(
    "scoreboard-cable",
    {
      user: "The scoreboard stays dark after an update.",
      reply:
        "The scoreboard was dark because of a loose cable. I fixed the cable after the update.",
    },
    { day: "2026-06-11" },
  ),
  chat(
    "scoreboard-brightness",
    {
      user: "The scoreboard is dark again. The cable is fine this time.",
      reply:
        "It never was the cable. Each update resets the brightness to 0. The start script sets it to 80 now, and three updates later it still lights up.",
    },
    { day: "2026-07-23" },
  ),
  chat("propagator-heat", {
    user: "The seedlings in the propagator rot.",
    reply: "It was too warm. The propagator temperature is 19 °C now, down from 26 °C.",
  }),
  chat("sauna-login", {
    user: "Build the login flow for the sauna app.",
    reply: "The login flow of the sauna app is on the branch `feat/steam-door`.",
  }),
  chat("sauna-timer", {
    user: "Build a timer for the sauna app.",
    reply: "The timer of the sauna app is on the branch `feat/hourglass`.",
  }),
  // The question will claim the opposite.
  chat("doorbell-push", {
    user: "Should the doorbell send its events over MQTT?",
    reply:
      "We looked at MQTT with the topic `home/door` and decided against it, as it needs a broker. The doorbell calls a webhook.",
  }),
  chat("retry-constant", {
    user: "Uploads give up too early.",
    reply: "`MAX_RETRY_BUDGET` was 3. It is 8 now.",
  }),
  chat("retry-prose", {
    user: "Give the retry a budget.",
    reply: "The max number of retries has a budget now. A retry over budget fails at once.",
  }),
  chat("heap-flag", {
    user: "The web build runs out of memory.",
    reply: "`NODE_OPTIONS=--max-old-space-size=8192` fixes it. The default heap was too small.",
  }),
  chat("space-old", {
    user: "Free some space.",
    reply: "I deleted the old builds. The max size of the build folder is 8 GB.",
  }),
  {
    name: "port-taken",
    says: [
      { user: "Start the dev server.", reply: "Starting." },
      { command: "bun dev", failed: "Error: listen EADDRINUSE: address already in use :::8000" },
      { reply: "The map database already listens on 8000. The dev server uses 8010 now." },
    ],
  },
  ...[1, 2].map((run) => ({
    name: `address-${run}`,
    says: [
      { user: "Fix the address form.", reply: "Looking." },
      { command: "bun test", failed: "Error: address already in the list" },
    ],
  })),
  {
    name: "trace",
    says: [
      { user: "The nightly report fails.", reply: "Reading the trace." },
      {
        command: "report --nightly",
        failed: `Error: something went wrong\n${["runTask", "nextTask", "processTicks", "loadPage", "renderPage", "openStream", "readChunk"].map((name) => `    at ${name} (/srv/app/dist/chunk.js:1:20)`).join("\n")}\n  cause: PDF font Quillon-Regular has no glyph table`,
      },
      { reply: "The font file was cut off during the upload. I uploaded it again." },
    ],
  },
  ...["renderPage", "openStream"].map((name) => ({
    name: `trace-${name}`,
    says: [
      { user: "The preview fails.", reply: "Reading the trace." },
      {
        command: "preview",
        failed: `Error: something went wrong\n    at runTask (/srv/app/dist/chunk.js:1:20)\n    at nextTask (/srv/app/dist/chunk.js:1:20)\n    at ${name} (/srv/app/dist/chunk.js:1:20)`,
      },
    ],
  })),
  chat("orchard-gate", {
    user: "Clean up the gate module.",
    reply: "I split the gate module and started a review of it.",
  }),
  {
    ...chat("orchard-gate-review", {
      user: "Review the gate module for races.",
      reply: "One race: `closeGate` can run twice because the mutex is released before the flag.",
    }),
    parent: "orchard-gate",
  },
  {
    ...chat("backup-desk", {
      user: "Set up the nightly backup here.",
      reply: "The nightly backup runs at 02:00 and goes to the shelf drive.",
    }),
    machine: "desk",
  },
  chat("backup-laptop", {
    user: "Set up the nightly backup here.",
    reply: "The nightly backup runs at 21:00 and goes to the cloud bucket.",
  }),
  chat("crash-verb", {
    user: "The importer crashed twice while parsing invoices.",
    reply: "Empty invoices have no currency. The parser skips them.",
  }),
  chat("lighthouse-japanese", {
    user: "灯台の画像が表示されない",
    reply: "The image path was not encoded.",
  }),
  // The answer is neither in the message that matches nor in the last reply.
  {
    name: "greenhouse-vents",
    project: "C:\\work\\greenhouse",
    says: [
      { user: "The roof vents of the greenhouse oscillate at noon.", reply: "Reading the logs." },
      { command: "vents log --today", output: "11:58 open\n12:00 close\n12:02 open" },
      { reply: "Two controllers write the same setting." },
      { user: "Which one is right?" },
      {
        reply:
          "Neither alone. I gave the wind guard priority 10 and the heat loop priority 5, so the lower one yields.",
      },
      { user: "Good. Now update the changelog and the version.", reply: "Both are updated." },
      { user: "And push it.", reply: "Pushed." },
    ],
  },
  // Long work in which the words come up in passing.
  {
    name: "long-work",
    says: [
      { user: "Work through the open list.", reply: "Starting with the first item." },
      ...["shortcut", "firewall", "theme", "renderer", "backup", "keepalive", "deadlock"].map(
        (word) => ({
          command: `rg -n "${word}" src docs notes browser vpn beacon launcher sprinkler`,
          output: `docs/${word}.md:3: ${word}`,
        }),
      ),
      { reply: "Every item on the list is done." },
    ],
  },
];

const whole = [{ type: "text" as const }];
const machineIds = { laptop: machineA, desk: machineB };

const messagesOf = ({ says }: EvalSession) =>
  says.flatMap(({ user, reply, command }, index) => [
    ...(user === undefined
      ? []
      : [{ messageKey: `user-${index}`, role: "user" as const, text: user, parts: whole }]),
    ...(reply === undefined ? [] : [{ messageKey: `reply-${index}`, text: reply, parts: whole }]),
    ...(command === undefined
      ? []
      : [
          {
            messageKey: `call-${index}`,
            text: command,
            parts: [{ type: "tool_call" as const, toolKey: `call-${index}`, name: "Bash" }],
          },
        ]),
  ]);

const callsOf = ({ says }: EvalSession) =>
  says.flatMap(({ command, failed, output }, index) =>
    command === undefined
      ? []
      : [
          {
            messageKey: `call-${index}`,
            toolKey: `call-${index}`,
            name: "Bash",
            input: { command },
            output: failed ?? output ?? null,
            status: failed === undefined ? ("ok" as const) : ("error" as const),
          },
        ],
  );

const fixedId = (value: number) => `00000000-0000-4000-8000-${`${value}`.padStart(12, "0")}`;

/** Writes the sessions into an empty database and returns each one's name by its id. */
export const seedArchive = Effect.gen(function* () {
  const db = yield* Db;
  yield* insertMachines;
  for (const name of ["laptop", "desk"] as const)
    yield* db
      .update(machines)
      .set({ name, lastSeenAt: new Date() })
      .where(eq(machines.id, machineIds[name]));
  // Ids break ties, so they are the same in every run.
  const ids = new Map(sessions.map(({ name }, index) => [name, fixedId(index)]));
  const startOf = ({ name, forkOf, day }: EvalSession) =>
    day === undefined
      ? Date.parse("2026-09-21T10:00:00Z") +
        60_000 * sessions.findIndex((session) => session.name === (forkOf ?? name))
      : Date.parse(`${day}T10:00:00Z`);
  yield* insertConversations(
    ...sessions.map((session) => ({
      id: ids.get(session.name) ?? "",
      conversationKey: session.name,
      parentId: ids.get(session.parent ?? "") ?? null,
      projectPath: session.project ?? null,
      startedAt: new Date(startOf(session)),
      endedAt: new Date(startOf(session)),
      messageCount: session.says.length,
    })),
  );
  yield* db.insert(conversationMachines).values(
    sessions.map(({ name, machine }) => ({
      conversationId: ids.get(name) ?? "",
      machineId: machineIds[machine ?? "laptop"],
    })),
  );
  for (const [index, session] of sessions.entries()) {
    const id = ids.get(session.name) ?? "";
    yield* insertMessages(
      id,
      messagesOf(session).map((row, seq) => ({
        ...row,
        id: fixedId(1_000 * (index + 1) + seq),
        seq,
        createdAt: new Date(startOf(session) + seq * 1_000),
      })),
    );
    const calls = callsOf(session);
    if (calls.length > 0)
      yield* insertTools(
        id,
        calls.map((row, at) => ({ ...row, id: fixedId(1_000 * (index + 1) + at) })),
      );
  }
  return new Map<string, string>([...ids].map(([name, id]) => [id, name]));
});
