import { Database } from "bun:sqlite";
import { win32 } from "node:path";

import {
  appDataDir,
  type HostEnv,
  type SourceDescriptor,
  type SourceProvider,
  type SourceRoot,
  type SqliteTableSource,
} from "@aqt/turnstash-core";
import { Effect } from "effect";

import { distinctRoots, joinFrom } from "../roots.ts";
import { walkFiles } from "../walk.ts";
import { readVscodeChat } from "./vscode.ts";

const vscodeVariants = ["Code", "Code - Insiders", "VSCodium"] as const;

const roots = (host: HostEnv): ReadonlyArray<SourceRoot> => {
  const { env, home } = host;
  const globalStorage = env["TURNSTASH_COPILOT_GLOBAL_STORAGE_DIR"];
  const workspaceStorage = env["TURNSTASH_COPILOT_WORKSPACE_STORAGE_DIR"];
  const store = env["TURNSTASH_COPILOT_SESSION_STORE_DB"];
  const vscode = (...segments: ReadonlyArray<string>) =>
    vscodeVariants.map((variant) => joinFrom(host, appDataDir(host), variant, "User", ...segments));
  const candidates = [
    {
      label: "copilot-cli-sessions",
      paths: [
        env["TURNSTASH_COPILOT_SESSION_STATE_DIR"] ??
          (home && joinFrom(host, home, ".copilot", "session-state")),
      ],
    },
    {
      label: "copilot-cli-store",
      paths: [
        store === undefined
          ? home && joinFrom(host, home, ".copilot")
          : store && win32.dirname(store),
      ],
    },
    {
      label: "copilot-vscode-store",
      paths: globalStorage
        ? [joinFrom(host, globalStorage, "github.copilot-chat")]
        : vscode("globalStorage", "github.copilot-chat"),
    },
    {
      label: "copilot-vscode-chats",
      paths:
        workspaceStorage === undefined
          ? home
            ? vscode("workspaceStorage")
            : []
          : [workspaceStorage],
    },
  ];
  return distinctRoots(
    candidates.flatMap(({ label, paths }) =>
      paths.flatMap((path) => (path === "" ? [] : [{ path, label }])),
    ),
  );
};

const storeTables = [
  { table: "assistant_usage_events", required: ["id", "session_id", "model"] },
  { table: "sessions", required: ["id"] },
  { table: "turns", required: ["id", "session_id"] },
] as const;

const columnsOf = (db: Database, table: string): ReadonlySet<string> =>
  new Set(
    db
      .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
      .all()
      .map((column) => column.name),
  );

const storeDescriptors = (
  root: SourceRoot,
  relativePath: string,
  absolutePath: string,
): ReadonlyArray<SqliteTableSource> => {
  let db: Database | undefined;
  try {
    db = new Database(absolutePath, { readonly: true });
    const opened = db;
    return storeTables
      .filter(({ table, required }) => {
        const columns = columnsOf(opened, table);
        return required.every((column) => columns.has(column));
      })
      .map(({ table }) => ({ kind: "sqlite", root, relativePath, table, keyColumn: "id" }));
  } catch {
    // A locked, corrupt or half-replaced store yields no descriptor, which leaves the agent's
    // checkpoint where it is so the stream is retried on the next pass.
    return [];
  } finally {
    db?.close();
  }
};

const accept = (relativePath: string): boolean =>
  relativePath.endsWith("/events.jsonl") ||
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.jsonl$/i.test(relativePath) ||
  relativePath.endsWith(".db");

const storeRootLabels = new Set(["copilot-cli-store", "copilot-vscode-store"]);

const walkDepth = (root: SourceRoot): number => (storeRootLabels.has(root.label) ? 1 : 2);

const candidates = (root: SourceRoot) =>
  root.label === "copilot-vscode-chats"
    ? walkFiles(root, (relativePath) => /^[^/]+\/chatSessions\/[^/]+\.jsonl?$/.test(relativePath), {
        maxDepth: 3,
      })
    : walkFiles(root, accept, { maxDepth: walkDepth(root) });

export const copilotSource: SourceProvider = {
  id: "copilot",
  roots,
  candidates,
  discover: Effect.fn("Copilot.discover")(function* (root: SourceRoot) {
    const files = yield* candidates(root);
    if (root.label === "copilot-vscode-chats") {
      return files.map((file): SourceDescriptor => ({
        kind: "json",
        root,
        relativePath: file.relativePath,
        readRecords: readVscodeChat,
      }));
    }
    const descriptors: Array<SourceDescriptor> = [];
    for (const file of files) {
      if (file.relativePath.endsWith(".db")) {
        descriptors.push(...storeDescriptors(root, file.relativePath, file.absolutePath));
      } else {
        descriptors.push({ kind: "jsonl", root, relativePath: file.relativePath });
      }
    }
    return descriptors;
  }),
};
