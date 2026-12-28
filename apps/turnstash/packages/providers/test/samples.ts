import { join } from "node:path";

import {
  type ProviderId,
  type SourceRecordRow,
  type SourceRoot,
  StreamId,
  streamIdOf,
} from "@aqt/turnstash-core";

import copilotStore from "./fixtures/copilot/session-store.json";
import cursorFixture from "./fixtures/cursor/conversation.json";
import opencodeLegacy from "./fixtures/opencode/legacy.json";
import { canonical, fileRows, fixtures, jsonlRows, row, sqliteRows } from "./support.ts";

export const claudeSession = "11111111-1111-4111-8111-111111111111";
export const claudeFiles = {
  transcript: `projects/example-slug/${claudeSession}.jsonl`,
  subagent: `projects/example-slug/${claudeSession}/subagents/agent-aaaaaaaaaaaaaaaaa.jsonl`,
  subagentMeta: `projects/example-slug/${claudeSession}/subagents/agent-aaaaaaaaaaaaaaaaa.meta.json`,
} as const;
export const claudeRows = async (
  root: SourceRoot = { path: join(fixtures, "claude/config"), label: "Claude Code" },
): Promise<ReadonlyArray<SourceRecordRow>> =>
  (
    await Promise.all(
      Object.values(claudeFiles).map((file) =>
        fileRows(join(fixtures, "claude/config"), root, file),
      ),
    )
  ).flat();

export const codexGuardian =
  "sessions/2026/09/20/rollout-2026-09-20T10-58-17-00000000-0000-7000-0000-00000000bbbb.jsonl";
export const codexRows = async (
  file: string,
  machine = "machine-a",
): Promise<ReadonlyArray<SourceRecordRow>> =>
  jsonlRows(
    StreamId.make(`${machine}/jsonl/${file}`),
    await Bun.file(join(fixtures, "codex", file)).text(),
  );

/** An OpenCode row, with the JSON columns as the text or the BLOB a build stores. */
export const opencodeRow = (
  table: string,
  columns: Record<string, unknown>,
  {
    root = { path: "/home/dev/.local/share/opencode", label: "opencode" },
    observedAt = "2026-09-20T10:00:00.000Z",
    blob = false,
  }: { readonly root?: SourceRoot; readonly observedAt?: string; readonly blob?: boolean } = {},
): SourceRecordRow => {
  const encoded = Object.entries(columns).map(([key, value]) => {
    if ((key !== "data" && key !== "model") || typeof value !== "object" || value === null)
      return [key, value] as const;
    const text = JSON.stringify(value);
    return [key, blob && key === "data" ? Buffer.from(text).toString("base64") : text] as const;
  });
  return sqliteRows(root, "opencode.db", observedAt)(table, Object.fromEntries(encoded));
};
export const opencodeRows = (root?: SourceRoot): ReadonlyArray<SourceRecordRow> => {
  const options = root === undefined ? {} : { root };
  return [
    opencodeRow("session", opencodeLegacy.session, options),
    opencodeRow("message", opencodeLegacy.assistantMessage, options),
    opencodeRow("message", opencodeLegacy.userMessage, options),
    ...opencodeLegacy.parts.map((part) => opencodeRow("part", part, options)),
  ];
};

export const cursorComposer = cursorFixture.composerId;
export const cursorPayload = (key: string, value: unknown, blob = false): string => {
  const text = JSON.stringify(value);
  return canonical({ key, value: blob ? Buffer.from(text).toString("base64") : text });
};
export const cursorStream = (machine: string, table: string): StreamId =>
  StreamId.make(`${machine}/sqlite/state.vscdb#${table}`);
export const cursorRows = (
  machine = "machine-a",
  observedAt = "2026-09-20T10:00:00.000Z",
): ReadonlyArray<SourceRecordRow> => [
  ...cursorFixture.diskKv.map(({ key, value, blob }) =>
    row(cursorStream(machine, "cursorDiskKV"), key, cursorPayload(key, value, blob), observedAt),
  ),
  ...cursorFixture.composerHeaders.map((entry) =>
    row(
      cursorStream(machine, "composerHeaders"),
      entry.composerId,
      canonical({ ...entry, value: JSON.stringify(entry.value) }),
      observedAt,
    ),
  ),
];

export const copilotSession = "11111111-1111-4111-8111-111111111111";
export const copilotEvents = `${copilotSession}/events.jsonl`;
export const copilotJournal = (home = "/home/a"): Promise<ReadonlyArray<SourceRecordRow>> =>
  fileRows(
    join(fixtures, "copilot/session-state"),
    { path: `${home}/.copilot/session-state`, label: "copilot-cli-sessions" },
    copilotEvents,
  );
export const copilotRow = (home = "/home/a") =>
  sqliteRows({ path: `${home}/.copilot`, label: "copilot-cli-store" }, "session-store.db");
export const copilotRows = async (home?: string): Promise<ReadonlyArray<SourceRecordRow>> => [
  ...(await copilotJournal(home)),
  ...copilotStore.paired.map((usage) => copilotRow(home)("assistant_usage_events", usage)),
];

export const geminiBeta = "7b41d0e2/chats/session-beta.jsonl";
export const geminiRows = (
  relativePath: string,
  home = "/Users/a",
): Promise<ReadonlyArray<SourceRecordRow>> =>
  fileRows(
    join(fixtures, "gemini/tmp"),
    { path: `${home}/.gemini/tmp`, label: "tmp" },
    relativePath,
  );

export const piSession = "019bd7a3-1c00-7f2a-9c41-0a1b2c3d4e5f";
export const piTranscript = `--Users-dev-Code-demo--/2026-09-04T22-49-56.397Z_${piSession}.jsonl`;
export const piRows = (
  relativePath: string,
  root: SourceRoot = { path: join(fixtures, "pi/sessions"), label: "pi" },
): Promise<ReadonlyArray<SourceRecordRow>> =>
  fileRows(join(fixtures, "pi/sessions"), root, relativePath);

const varint = (value: number): Array<number> =>
  value < 0x80 ? [value] : [(value & 0x7f) | 0x80, ...varint(Math.floor(value / 0x80))];
export const protoInt = (field: number, value: number) => [...varint(field << 3), ...varint(value)];
const protoBytes = (field: number, payload: ReadonlyArray<number>) => [
  ...varint((field << 3) | 2),
  ...varint(payload.length),
  ...payload,
];
const protoText = (field: number, value: string) =>
  protoBytes(field, [...new TextEncoder().encode(value)]);

const usageRow = (input: {
  idx: number;
  steps: ReadonlyArray<number>;
  inputTokens: number;
  outputTokens: number;
  response?: number;
  thinking: number;
  responseId: string;
  seconds: number;
  raw: string;
  display: string;
}) => {
  const usage = [
    ...protoInt(2, input.inputTokens),
    ...protoInt(3, input.outputTokens),
    ...protoInt(9, input.response ?? 0),
    ...protoInt(10, input.thinking),
    ...protoText(11, input.responseId),
  ];
  const chat = [
    ...protoBytes(4, usage),
    ...protoBytes(9, protoBytes(4, protoInt(1, input.seconds))),
    ...protoText(19, input.raw),
    ...protoText(21, input.display),
  ];
  const root = [...protoBytes(1, chat), ...protoBytes(2, input.steps.flatMap(varint))];
  return JSON.stringify({
    data: Buffer.from(root).toString("base64"),
    idx: input.idx,
    size: root.length,
  });
};

const antigravityRoot = { path: "/home/dev/.gemini/antigravity-cli", label: "antigravity-cli" };
export const antigravityStreams = (root: SourceRoot = antigravityRoot) => ({
  usage: streamIdOf({
    kind: "sqlite",
    root,
    relativePath: "conversations/cascade-1.db",
    table: "gen_metadata",
    keyColumn: "idx",
  }),
  transcript: streamIdOf({
    kind: "jsonl",
    root,
    relativePath: "brain/cascade-1/.system_generated/logs/transcript_full.jsonl",
  }),
});
export const antigravitySteps = [
  {
    step_index: 0,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: "2026-09-21T09:00:00Z",
    content: "<USER_REQUEST>add a login page</USER_REQUEST>",
  },
  {
    step_index: 1,
    source: "SYSTEM",
    type: "GENERIC",
    status: "DONE",
    created_at: "2026-09-21T09:00:00Z",
    content: `You have read and write access to the following workspace(s):\n- file:///${process.platform === "win32" ? "C:/" : ""}Users/dev/proj%20x\n`,
  },
  {
    step_index: 2,
    source: "MODEL",
    type: "RUN_COMMAND",
    status: "ERROR",
    created_at: "2026-09-21T09:00:05Z",
    content: "Created At: 09:00\nOutput:\nok",
  },
  {
    step_index: 3,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-09-21T09:00:08Z",
    content: "Done, the page exists.",
    thinking: "plan first",
  },
] as const;
export const antigravityRows = (root?: SourceRoot): ReadonlyArray<SourceRecordRow> => {
  const { transcript, usage } = antigravityStreams(root);
  return [
    ...antigravitySteps.map((step, index) => row(transcript, index * 100, JSON.stringify(step))),
    row(
      usage,
      0,
      usageRow({
        idx: 0,
        steps: [2, 3],
        inputTokens: 18124,
        outputTokens: 192,
        thinking: 47,
        responseId: "resp-1",
        seconds: 1_789_000_000,
        raw: "gemini-3-flash-agent",
        display: "Gemini 3.5 Flash (High)",
      }),
    ),
    row(
      usage,
      1,
      usageRow({
        idx: 1,
        steps: [9],
        inputTokens: 100,
        outputTokens: 0,
        response: 7,
        thinking: 3,
        responseId: "resp-2",
        seconds: 1_789_000_010,
        raw: "MODEL_PLACEHOLDER_1",
        display: "",
      }),
    ),
  ];
};

interface Sample {
  readonly key: string;
  /** The conversation's rows as this machine sent them, and as a second machine would. */
  readonly rows: (second: boolean) => Promise<ReadonlyArray<SourceRecordRow>>;
}

const secondRoot: SourceRoot = { path: "/other/machine", label: "second" };

export const samples: Readonly<Record<ProviderId, Sample>> = {
  claude: { key: claudeSession, rows: (second) => claudeRows(second ? secondRoot : undefined) },
  codex: {
    key: "00000000-0000-7000-0000-00000000bbbb",
    rows: (second) => codexRows(codexGuardian, second ? "machine-b" : "machine-a"),
  },
  opencode: {
    key: opencodeLegacy.session.id,
    rows: async (second) => opencodeRows(second ? secondRoot : undefined),
  },
  cursor: {
    key: cursorComposer,
    rows: async (second) => cursorRows(second ? "machine-b" : "machine-a"),
  },
  copilot: { key: copilotSession, rows: (second) => copilotRows(second ? "/Users/b" : "/home/a") },
  gemini: {
    key: geminiBeta,
    rows: (second) => geminiRows(geminiBeta, second ? "/home/b" : "/Users/a"),
  },
  pi: {
    key: piSession,
    rows: (second) => piRows(piTranscript, second ? secondRoot : undefined),
  },
  antigravity: {
    key: "cascade-1",
    rows: async (second) => antigravityRows(second ? secondRoot : undefined),
  },
};
