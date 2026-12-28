import {
  hostEnvFromProcess,
  isExcludedPath,
  type HostEnv,
  type SourceDescriptor,
  type SourceProvider,
  type SourceRoot,
} from "@aqt/turnstash-core";
import { Effect } from "effect";

import { distinctRoots, joinFrom } from "../roots.ts";
import { listDirectory, walkFiles } from "../walk.ts";

const scannedTables = ["session_v2", "session_message", "session", "message", "part"] as const;

const fileStoreDirectories = ["session", "message", "part"] as const;

const trimmed = (value: string | undefined): string | undefined => value?.trim() || undefined;

const dataHome = (host: HostEnv): string =>
  trimmed(host.env["XDG_DATA_HOME"]) ?? joinFrom(host, host.home, ".local", "share");

const roots = (host: HostEnv): ReadonlyArray<SourceRoot> => {
  const override = trimmed(host.env["OPENCODE_DATA_DIR"]);
  return distinctRoots([
    ...(override === undefined ? [] : [{ path: override, label: "opencode (OPENCODE_DATA_DIR)" }]),
    { path: joinFrom(host, dataHome(host), "opencode"), label: "opencode" },
  ]);
};

export const opencodeSource: SourceProvider = {
  id: "opencode",
  roots,
  discover: Effect.fn("Opencode.discover")(function* (root: SourceRoot) {
    // discover() is handed a root, not the HostEnv, so the db prefix override is read here.
    const prefix = trimmed(hostEnvFromProcess().env["OPENCODE_DB_PREFIX"]) ?? "opencode";
    const databases = (yield* listDirectory(root.path)).filter(
      (entry) => entry.startsWith(prefix) && entry.endsWith(".db") && !isExcludedPath(entry),
    );
    const descriptors: Array<SourceDescriptor> = databases.flatMap((relativePath) =>
      scannedTables.map((table) => ({
        kind: "sqlite" as const,
        root,
        relativePath,
        table,
        keyColumn: "id",
      })),
    );
    for (const directory of fileStoreDirectories) {
      const files = yield* walkFiles(root, (relativePath) => relativePath.endsWith(".json"), {
        maxDepth: 3,
        within: [`storage/${directory}`],
      });
      for (const { relativePath } of files) descriptors.push({ kind: "json", root, relativePath });
    }
    return descriptors;
  }),
};
