import { expect, test } from "bun:test";

import {
  type HostEnv,
  NormalizedConversation,
  type ProviderId,
  providerIds,
} from "@aqt/turnstash-core";
import { Option, Schema } from "effect";

import { normalizers, sourceProviders } from "../src/index.ts";
import { samples } from "./samples.ts";
import { discover, normalizeWith, rootPaths, row, trimWith } from "./support.ts";

const unique = (keys: ReadonlyArray<string>) => new Set(keys).size === keys.length;

test.each(providerIds)("%s records normalize to a consistent conversation", async (provider) => {
  const normalizer = normalizers[provider];
  const { key, rows } = samples[provider];
  const records = await rows(false);
  const keyed = records.map((record) =>
    Option.getOrNull(normalizer.conversationKeyOf(record.streamId, record.payload)),
  );
  expect([...new Set(keyed)]).toEqual([key]);

  const conversation = normalizeWith(normalizer)(key, records);
  expect(Schema.is(NormalizedConversation)(conversation)).toBe(true);
  const { messages, requests, toolExecutions } = conversation;
  expect(messages.map((message) => message.seq)).toEqual(messages.map((_, index) => index));
  const messageKeys = messages.map((message) => message.messageKey);
  expect(unique(messageKeys)).toBe(true);
  expect(unique(toolExecutions.map((tool) => tool.toolKey))).toBe(true);
  expect(unique(requests.map((request) => request.requestKey))).toBe(true);
  for (const { messageKey } of [...toolExecutions, ...requests])
    if (messageKey !== undefined) expect(messageKeys).toContain(messageKey);
});

test.each(providerIds)(
  "%s records from two machines, in any order, normalize once",
  async (provider) => {
    const normalize = normalizeWith(normalizers[provider]);
    const { key, rows } = samples[provider];
    const single = normalize(key, await rows(false));
    const both = [...(await rows(true)), ...(await rows(false))];
    expect(normalize(key, both)).toEqual(single);
    expect(normalize(key, both.toReversed())).toEqual(single);
  },
);

test.each(providerIds)(
  "%s records trim to a stable form that normalizes the same",
  async (provider) => {
    const normalizer = normalizers[provider];
    const trim = trimWith(normalizer);
    const { key, rows } = samples[provider];
    const records = await rows(false);
    const trimmed = records.map(trim);
    expect(trimmed.map(trim)).toEqual(trimmed);
    expect(normalizer.normalize(key, trimmed)).toEqual(normalizer.normalize(key, records));
  },
);

test.each(providerIds)(
  "%s records that cannot be read form no conversation, alone or beside readable ones",
  async (provider) => {
    const normalizer = normalizers[provider];
    const { key, rows } = samples[provider];
    const records = await rows(false);
    const broken = records.map((record) =>
      row(record.streamId, `${record.recordKey}9`, "not json"),
    );
    expect(normalizer.normalize(key, broken)).toBeNull();
    expect(normalizer.normalize(key, [...records, ...broken])).toEqual(
      normalizer.normalize(key, records),
    );
  },
);

const sourceOf = (id: string) => {
  const source = sourceProviders.find((candidate) => candidate.id === id);
  if (source === undefined) throw new Error(`no source for ${id}`);
  return source;
};

test.each(providerIds)("%s finds nothing below a root that does not exist", async (provider) => {
  expect(await discover(sourceOf(provider), { path: "/missing", label: "missing" })).toEqual([]);
});

const linux: HostEnv = { os: "linux", home: "/home/dev", env: {} };
const mac: HostEnv = { os: "darwin", home: "/Users/dev", env: {} };
const windows: HostEnv = {
  os: "win32",
  home: "C:\\Users\\dev",
  env: { APPDATA: "D:\\Roaming", LOCALAPPDATA: "D:\\Local" },
};
const support = "/Users/dev/Library/Application Support";
const copilotStorage = (variant: string) =>
  `${support}/${variant}/User/globalStorage/github.copilot-chat`;

const roots: ReadonlyArray<readonly [ProviderId, HostEnv, ReadonlyArray<string>]> = [
  ["claude", linux, ["/home/dev/.claude", "/home/dev/.config/Claude/local-agent-mode-sessions"]],
  [
    "claude",
    windows,
    [
      "C:\\Users\\dev\\.claude",
      "D:\\Roaming\\Claude\\local-agent-mode-sessions",
      "D:\\Local\\Packages",
    ],
  ],
  [
    "claude",
    { ...mac, env: { CLAUDE_CONFIG_DIRS: "~/alt:/opt/claude:~/alt" } },
    ["/Users/dev/alt", "/opt/claude", `${support}/Claude/local-agent-mode-sessions`],
  ],
  [
    "claude",
    { ...mac, env: { CLAUDE_CONFIG_DIR: "/opt/claude", TURNSTASH_DESKTOP_SESSIONS_DIR: "/desk" } },
    ["/opt/claude", "/desk"],
  ],
  ["codex", mac, ["/Users/dev/.codex"]],
  ["codex", windows, ["C:\\Users\\dev\\.codex"]],
  ["codex", { ...linux, env: { CODEX_HOME: "/srv/codex" } }, ["/srv/codex", "/home/dev/.codex"]],
  ["codex", { ...linux, env: { CODEX_HOME: "/home/dev/.codex/" } }, ["/home/dev/.codex/"]],
  ["opencode", linux, ["/home/dev/.local/share/opencode"]],
  ["opencode", windows, ["C:\\Users\\dev\\.local\\share\\opencode"]],
  ["opencode", { ...linux, env: { XDG_DATA_HOME: "/data" } }, ["/data/opencode"]],
  [
    "opencode",
    { ...linux, env: { OPENCODE_DATA_DIR: "/data/mimocode" } },
    ["/data/mimocode", "/home/dev/.local/share/opencode"],
  ],
  [
    "cursor",
    mac,
    [`${support}/Cursor/User/globalStorage`, `${support}/Cursor Nightly/User/globalStorage`],
  ],
  [
    "cursor",
    { ...windows, env: { ...windows.env, TURNSTASH_CURSOR_DB: "E:\\db\\state.vscdb" } },
    [
      "E:\\db",
      "D:\\Roaming\\Cursor\\User\\globalStorage",
      "D:\\Roaming\\Cursor Nightly\\User\\globalStorage",
    ],
  ],
  [
    "copilot",
    mac,
    [
      "/Users/dev/.copilot/session-state",
      "/Users/dev/.copilot",
      copilotStorage("Code"),
      copilotStorage("Code - Insiders"),
      copilotStorage("VSCodium"),
      `${support}/Code/User/workspaceStorage`,
      `${support}/Code - Insiders/User/workspaceStorage`,
      `${support}/VSCodium/User/workspaceStorage`,
    ],
  ],
  [
    "copilot",
    {
      ...linux,
      env: {
        TURNSTASH_COPILOT_SESSION_STATE_DIR: "/mnt/journals",
        TURNSTASH_COPILOT_SESSION_STORE_DB: "/mnt/store/session-store.db",
        TURNSTASH_COPILOT_GLOBAL_STORAGE_DIR: "/mnt/vscode/globalStorage",
        TURNSTASH_COPILOT_WORKSPACE_STORAGE_DIR: "/mnt/vscode/workspaceStorage",
      },
    },
    [
      "/mnt/journals",
      "/mnt/store",
      "/mnt/vscode/globalStorage/github.copilot-chat",
      "/mnt/vscode/workspaceStorage",
    ],
  ],
  ["gemini", windows, ["C:\\Users\\dev\\.gemini\\tmp"]],
  [
    "gemini",
    { ...linux, env: { GEMINI_SESSIONS_DIR: "/data/chats", GEMINI_DIR: "/data/gemini" } },
    ["/data/chats", "/data/gemini/tmp", "/home/dev/.gemini/tmp"],
  ],
  [
    "pi",
    windows,
    ["C:\\Users\\dev\\.pi\\agent\\sessions", "C:\\Users\\dev\\.omp\\agent\\sessions"],
  ],
  [
    "pi",
    { ...linux, env: { PI_SESSIONS_DIR: "/data/pi" } },
    ["/data/pi", "/home/dev/.pi/agent/sessions", "/home/dev/.omp/agent/sessions"],
  ],
  [
    "antigravity",
    mac,
    ["antigravity-cli", "antigravity", "antigravity-ide"].map((app) => `/Users/dev/.gemini/${app}`),
  ],
];

test.each(roots)(
  "%s roots put overrides before the defaults of each OS",
  (provider, host, paths) => {
    expect(rootPaths(sourceOf(provider), host)).toEqual(paths);
  },
);

test("an override that names nothing falls back to the defaults", () => {
  for (const host of [linux, mac, windows]) {
    for (const [provider, variable] of [
      ["codex", "CODEX_HOME"],
      ["copilot", "TURNSTASH_COPILOT_GLOBAL_STORAGE_DIR"],
      ["cursor", "TURNSTASH_CURSOR_DB"],
      ["gemini", "GEMINI_DIR"],
      ["opencode", "OPENCODE_DATA_DIR"],
      ["pi", "PI_SESSIONS_DIR"],
      ["antigravity", "ANTIGRAVITY_DATA_DIR"],
    ] as const) {
      const { roots } = sourceOf(provider);
      expect(roots({ ...host, env: { ...host.env, [variable]: "" } })).toEqual(roots(host));
    }
  }
});
