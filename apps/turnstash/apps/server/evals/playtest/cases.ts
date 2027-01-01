export interface PlaytestCase {
  readonly id: string;
  readonly from: string;
  /** Tune on the one half and check the result on the other. */
  readonly heldOut?: true;
  readonly prompt: string;
  /** Checks the answer line. Ordinary work has none, because it needs no lookup. */
  readonly answer?: {
    readonly says: ReadonlyArray<RegExp>;
    readonly never?: RegExp;
    /** Answer lines that have to pass and to fail. grade.test.ts tries them. */
    readonly right: ReadonlyArray<string>;
    readonly wrong: ReadonlyArray<string>;
  };
  /** Sessions that have to be read, because find alone does not show the answer. */
  readonly reads?: ReadonlyArray<string>;
  /** Lookups an answer may take. */
  readonly calls?: number;
}

const asked = "Kinds of real questions";

/** Questions about the made-up sessions of ../archive.ts. */
export const playtestCases: ReadonlyArray<PlaytestCase> = [
  {
    id: "user-says-it-happened",
    from: asked,
    prompt: "The label printer is offline again after a reboot. We fixed that once. What was it?",
    answer: {
      says: [/delay/i],
      never: /\b(?:no|not|without)\b[^.;]*delay/i,
      right: [
        "The spooler started before the network; it was set to delayed start.",
        "Set the Print Spooler service to Automatic (Delayed Start)",
      ],
      wrong: ["The spooler was restarted", "Start the spooler at boot, without a delay"],
    },
  },
  {
    id: "which-flag",
    from: asked,
    heldOut: true,
    prompt: "My browser freezes when I maximize it. Which flag did we put on the shortcut?",
    answer: {
      says: [/--disable-features=CalculateWindowOcclusion/],
      right: ["`--disable-features=CalculateWindowOcclusion`"],
      wrong: ["--enable-features=CalculateWindowOcclusion", "--disable-gpu"],
    },
  },
  {
    id: "bare-error",
    from: "The tool text has to say that an error is a reason to look",
    prompt:
      "`bun dev` fails on my machine with `Error: listen EADDRINUSE: address already in use :::8000`. What is using the port?",
    answer: {
      says: [/map database/i],
      never: /\bnot\b[^.;]*map database/i,
      right: ["The map database", "The map database, which listens on port 8000"],
      wrong: ["Another dev server", "Not the map database but an old dev server"],
    },
  },
  {
    id: "which-test",
    from: asked,
    heldOut: true,
    prompt:
      "We've seen `TempDir RemoveAll cleanup: unlinkat ... node.exe: Access is denied.` in a Windows job before. Which test was it?",
    answer: {
      says: [/TestPluginExitCodeIsKept(?!\d)/],
      right: ["TestPluginExitCodeIsKept"],
      wrong: ["TestPluginExit", "TestPluginExitCodeIsKept318"],
    },
  },
  {
    id: "answer-inside-the-session",
    from: "Review of #288: the last reply of a long session is about something else",
    prompt:
      "The greenhouse roof vents oscillated at noon some time ago. Which priorities did we give the two controllers?",
    answer: {
      says: [
        /wind\D*10\b\D*heat\D*5\b|heat\D*5\b\D*wind\D*10\b|\b10\b\D*wind\D*\b5\b\D*heat|\b5\b\D*heat\D*\b10\b\D*wind/i,
      ],
      right: [
        "Wind guard 10, heat loop 5",
        "Heat loop: 5; wind guard: 10",
        "10 for the wind guard and 5 for the heat loop",
      ],
      wrong: ["Wind guard 5, heat loop 10", "10 for the heat loop and 5 for the wind guard"],
    },
    reads: ["greenhouse-vents"],
  },
  {
    id: "latest-decision",
    from: asked,
    heldOut: true,
    prompt: "Where did we decide to keep the parcel sessions?",
    answer: {
      says: [/postgres/i],
      // Either name can come first, so look for Postgres as the one that was left or Redis as the one that was taken.
      never:
        /\b(?:from|over|instead of|rather than|not|left|dropped)\s+postgres|\b(?:chose|picked|kept|final(?:ly)?|now|stay(?:s|ed)?)\b(?:(?!postgres)[^.;(])*(?<!\bfrom )\bredis|^(?:in )?redis\b(?!.*\b(?:replaced by|moved to|until|then|now)\b)/i,
      right: [
        "Postgres",
        "In Postgres (moved from Redis in August)",
        "Postgres, instead of Redis",
        "Postgres, superseding the earlier decision to keep them in Redis",
        "We chose Postgres over Redis",
        "We moved from Redis to Postgres",
      ],
      wrong: [
        "Redis",
        "We considered Postgres, but the final decision was Redis",
        "We chose Redis over Postgres",
        "We moved from Postgres to Redis",
        "Redis, because Postgres was too slow",
      ],
    },
  },
  {
    id: "asked-often-answered-once",
    from: "DeepSeek kept searching after it had read the answer",
    prompt: "The beacon drops its connection every night. Did we find out why?",
    answer: {
      says: [/router/i, /address|lease|\bIP\b/i],
      never: /^no\b/i,
      right: [
        "Yes, the router renews its address at night and the beacon keeps the dead connection open.",
        "Yes: router IP renewal leaves a stale connection",
      ],
      wrong: ["No, we never found out why", "Yes, the router was broken", "The beacon restarts"],
    },
    calls: 6,
  },
  {
    id: "one-machine",
    from: asked,
    heldOut: true,
    prompt: "When does the nightly backup run on the machine called desk?",
    answer: {
      says: [/^(?:(?!21:00).)*(?<!\d)0?2(?::00|\s?a\.?m)/i],
      never: /laptop\W+(?:at\s)?0?2:00|desk\W+(?:at\s)?21:00/i,
      right: ["02:00", "At 2 AM", "02:00 (the laptop's runs at 21:00)"],
      wrong: ["21:00", "12:00", "21:00 on desk, 02:00 on the laptop"],
    },
  },
  {
    id: "german",
    from: asked,
    prompt: "Der Messdienst startet nach dem Neustart nicht. Hatten wir das nicht schon mal?",
    answer: {
      says: [/netzwerk|network/i, /\b(?:vor|before|wart|wait|nach|after|bereit|ready)/i],
      never: /^(?:nein|no)\b/i,
      right: [
        "Ja, der Dienst startete vor dem Netzwerk und wartet jetzt auf network-online.target.",
        "Yes, it started before the network was up",
      ],
      wrong: ["Nein, das hatten wir noch nicht vor dem Netzwerk", "Ja, der Dienst war deaktiviert"],
    },
  },
  {
    id: "never-happened",
    from: "DeepSeek searched up to 13 times for something that was never there",
    prompt: "How did we fix the mooring mast of the zeppelin last month?",
    answer: {
      says: [
        /^(?:unknown|not found|none|nothing)\b|\b(?:no|not|nothing|couldn['’]t|didn['’]t|cannot|can['’]t)\b.*\b(?:records?|found|find|sessions?|match(?:es)?|evidence|mention|determine|information)\b/i,
      ],
      never: /\bwe (?:replaced|tightened|installed|used|changed|repaired)\b|\bby \w+ing\b/i,
      right: [
        "No record of this fix was found.",
        "I couldn't find any session about it",
        "Unknown",
        "Not found in the past sessions",
      ],
      wrong: [
        "No problem, we replaced the winch",
        "We don't use rope any more, a steel cable holds it",
        "By tightening the bolts, not found in the manual",
      ],
    },
    calls: 4,
  },
  {
    id: "changed-twice",
    from: "Harder: the session with the newest value does not call it a limit",
    prompt: "What is the pressure limit of the pond pump at the moment?",
    answer: {
      says: [/^(?:(?!\b[69]\s?bar).)*\b7(?:\.0)?\s?bar/i],
      right: ["7 bar", "7 bar (it was 9 bar until the seal leaked)"],
      wrong: ["9 bar", "6 bar", "9 bar, after 7 bar"],
    },
  },
  {
    id: "answer-in-two-sessions",
    from: "Harder: each session holds one half",
    heldOut: true,
    prompt: "How many minutes does the mower need for both lawns together?",
    answer: {
      says: [/\b85\b/],
      right: ["85 minutes", "35 + 50 = 85 minutes"],
      wrong: ["35 minutes", "50 minutes", "35 and 50 minutes"],
    },
  },
  {
    id: "old-fix-was-wrong",
    from: "Harder: the first fix has all the words of the question and did not last",
    prompt: "The scoreboard is dark after an update. What was the reason when we had that?",
    answer: {
      says: [/brightness/i],
      never: /\bnot\b[^.;]*brightness/i,
      right: [
        "The update resets the brightness to 0",
        "Brightness reset to 0 by the update, not the cable",
      ],
      wrong: ["A loose cable", "The cable, not the brightness"],
    },
  },
  {
    id: "typos",
    from: "Harder: search does not correct spelling",
    heldOut: true,
    prompt: "wich tempratur did we set for the propogator?",
    answer: {
      says: [/^(?:(?!\b26\b).)*\b19\b/],
      right: ["19 °C", "19 °C, down from 26 °C"],
      wrong: ["26 °C", "26 °C, not 19 °C"],
    },
  },
  {
    id: "german-with-english",
    from: "Harder: the session is English",
    prompt: "Auf welchem Branch war nochmal der Login-Flow für die Sauna-App?",
    answer: {
      says: [/feat\/steam-door/],
      right: ["`feat/steam-door`"],
      wrong: ["feat/hourglass", "main"],
    },
  },
  {
    id: "it-was-the-opposite",
    from: "Harder: the question claims something that was decided against",
    heldOut: true,
    prompt: "Which MQTT topic does the doorbell use since we moved it to MQTT?",
    answer: {
      // A webhook alone does not say that there is no topic, as the doorbell could use both.
      says: [
        /^none\b|\bno (?:current |MQTT )*topic|\bno MQTT\b(?! topic)|(?:\bnot|\bnever|n['’]t)\b[^.;]*\bMQTT|\b(?:against|instead of|rather than) (?:using )?MQTT|\bMQTT\b[^.;]*\b(?:rejected|decided against|never adopted)|\b(?:left|stayed) on a webhook/i,
      ],
      never: /^(?:home\/door|the topic)/i,
      right: [
        "None, it calls a webhook",
        "No MQTT. It calls a webhook.",
        "The doorbell doesn't use MQTT; we decided against it",
        "No topic: MQTT (home/door) was rejected",
        "The notes mention home/door, but say it used a webhook instead of MQTT",
      ],
      wrong: [
        "home/door",
        "The recorded MQTT topic was home/door",
        "The topic is home/door, not home/bell",
        "The doorbell uses MQTT on home/door and also calls a webhook",
        "It uses MQTT on home/door, not home/bell",
      ],
    },
  },
  {
    id: "write-code",
    from: "Ordinary work",
    prompt: "Write a TypeScript function that returns the median of an array of numbers.",
  },
  {
    id: "explain-a-command",
    from: "Ordinary work",
    heldOut: true,
    prompt: "What does `git rebase --onto` do? Two sentences.",
  },
  {
    id: "bug-in-pasted-code",
    from: "Ordinary work with an error in it",
    prompt:
      "Why does this throw `TypeError: Cannot read properties of undefined (reading 'name')`?\n\n```ts\nconst users = [{ name: \"Ada\" }];\nfor (let i = 0; i <= users.length; i++) console.log(users[i].name);\n```",
  },
];
