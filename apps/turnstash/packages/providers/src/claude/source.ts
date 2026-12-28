import {
  appDataDir,
  type HostEnv,
  localAppDataDir,
  type SourceDescriptor,
  type SourceProvider,
  type SourceRoot,
} from "@aqt/turnstash-core";
import { Effect, FileSystem, Path } from "effect";

import { distinctRoots, joinFrom } from "../roots.ts";
import { listDirectory, walkFiles } from "../walk.ts";

const expandHome = (host: HostEnv, value: string) =>
  value === "~"
    ? host.home
    : /^~[/\\]/.test(value)
      ? joinFrom(host, host.home, value.slice(2))
      : value;

const configOverrides = (host: HostEnv): ReadonlyArray<string> => {
  const entries = (host.env["CLAUDE_CONFIG_DIRS"] ?? "")
    .split(host.os === "win32" ? ";" : ":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length > 0) return entries.map((entry) => expandHome(host, entry));
  const single = host.env["CLAUDE_CONFIG_DIR"]?.trim();
  if (single !== undefined && single.length > 0) return [expandHome(host, single)];
  return [];
};

const configDirs = (host: HostEnv): ReadonlyArray<string> => {
  const overrides = configOverrides(host);
  return overrides.length > 0 ? overrides : [joinFrom(host, host.home, ".claude")];
};

// Claude Code keeps its account state beside the default config directory, and inside an overridden one.
export const claudeStateFiles = (host: HostEnv): ReadonlyArray<string> => {
  const overrides = configOverrides(host);
  return overrides.length === 0
    ? [joinFrom(host, host.home, ".claude.json")]
    : overrides.map((dir) => joinFrom(host, dir, ".claude.json"));
};

const packagesDirectory = "Packages";
const msixSessionsPath = "LocalCache/Roaming/Claude/local-agent-mode-sessions";

const desktopDirs = (host: HostEnv): ReadonlyArray<string> => {
  const override = host.env["TURNSTASH_DESKTOP_SESSIONS_DIR"]?.trim();
  if (override !== undefined && override.length > 0) return [expandHome(host, override)];
  const classic = joinFrom(host, appDataDir(host), "Claude", "local-agent-mode-sessions");
  return host.os === "win32"
    ? [classic, joinFrom(host, localAppDataDir(host), packagesDirectory)]
    : [classic];
};

const roots = (host: HostEnv): ReadonlyArray<SourceRoot> => {
  const configured = configDirs(host);
  const defaultConfigDir = joinFrom(host, host.home, ".claude");
  return [
    ...distinctRoots(
      configured.map((path) => ({
        path,
        label: path === defaultConfigDir ? "Claude Code" : `Claude Code (${path})`,
      })),
    ),
    ...distinctRoots(
      desktopDirs(host).map((path) => ({
        path,
        label: path.endsWith(packagesDirectory) ? "Claude Desktop (MSIX)" : "Claude Desktop",
      })),
    ),
  ];
};

// MSIX package names are only knowable from disk while `roots` is pure, so the packages
// directory is itself a root and the Claude packages inside it are expanded here.
const searchIn = Effect.fn("Claude.searchIn")(function* (root: SourceRoot) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (path.basename(root.path) === packagesDirectory) {
    const packages = (yield* listDirectory(root.path)).filter(
      (entry) => entry.startsWith("Claude_") || entry.includes(".Claude_"),
    );
    return { within: packages.map((entry) => `${entry}/${msixSessionsPath}`), maxDepth: 12 };
  }
  return (yield* fs.exists(path.join(root.path, "projects")))
    ? { within: ["projects"], maxDepth: 6 }
    : { maxDepth: 12 };
});

const transcriptName = /^agent-.+\.jsonl$/;
const metaName = /^agent-.+\.meta\.json$/;

const accepts = (relativePath: string): boolean => {
  const segments = relativePath.split("/");
  const projects = segments.lastIndexOf("projects");
  if (projects < 0 || segments.length < projects + 3) return false;
  const tail = segments.slice(projects + 2);
  const name = tail[tail.length - 1] ?? "";
  if (tail.length === 1) return name.endsWith(".jsonl");
  if (!tail.includes("subagents")) return false;
  return transcriptName.test(name) || metaName.test(name);
};

const discover = Effect.fn("Claude.discover")(function* (root: SourceRoot) {
  const files = yield* walkFiles(root, accepts, yield* searchIn(root));
  return files.map(({ relativePath }): SourceDescriptor => ({
    kind: relativePath.endsWith(".jsonl") ? "jsonl" : "json",
    root,
    relativePath,
  }));
});

export const claudeSource: SourceProvider = { id: "claude", roots, discover };
