import {
  isJsonObject,
  parseJsonObject,
  type HostEnv,
  type SourceDescriptor,
  type SourceProvider,
  type SourceRoot,
  zstdSuffix,
} from "@aqt/turnstash-core";
import { Effect, FileSystem, Option, Stream } from "effect";

import { distinctRoots, joinFrom } from "../roots.ts";
import { walkFiles, type WalkedFile } from "../walk.ts";

const rolloutPath =
  /^(?:sessions\/\d{4}\/\d{2}\/\d{2}|archived_sessions)\/rollout-[^/]+\.jsonl(?:\.zst)?$/;
const archivedPrefix = "archived_sessions/";

// session_meta embeds the full system prompt and runs to 21 KB, so the head read has to be
// generous or the first line comes back truncated mid-JSON.
const headBytes = 1024 * 1024;

const roots = (host: HostEnv): ReadonlyArray<SourceRoot> => {
  const configured = host.env["CODEX_HOME"];
  return distinctRoots([
    ...(configured ? [{ path: configured, label: "CODEX_HOME" }] : []),
    ...(host.home ? [{ path: joinFrom(host, host.home, ".codex"), label: ".codex" }] : []),
  ]);
};

const isRollout = Effect.fn("Codex.isRollout")(function* (absolutePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const head = yield* fs.stream(absolutePath, { bytesToRead: headBytes }).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runHead,
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none<string>())),
  );
  if (Option.isNone(head)) return false;
  const line = parseJsonObject(head.value);
  return line !== undefined && line["type"] === "session_meta" && isJsonObject(line["payload"]);
});

const isCompressed = (file: WalkedFile): boolean => file.relativePath.endsWith(zstdSuffix);

const uncompressedPath = (file: WalkedFile): string =>
  isCompressed(file) ? file.relativePath.slice(0, -zstdSuffix.length) : file.relativePath;

// Codex archives rollouts and compresses finished ones in place, so one session can briefly exist
// as several files. The unarchived copy wins, then the uncompressed one.
const rank = (file: WalkedFile): number =>
  (file.relativePath.startsWith(archivedPrefix) ? 2 : 0) + (isCompressed(file) ? 1 : 0);

const liveFirst = (files: ReadonlyArray<WalkedFile>): ReadonlyArray<WalkedFile> => {
  const byBasename = new Map<string, WalkedFile>();
  for (const file of files) {
    const path = uncompressedPath(file);
    const basename = path.slice(path.lastIndexOf("/") + 1);
    const kept = byBasename.get(basename);
    if (kept === undefined || rank(file) < rank(kept)) byBasename.set(basename, file);
  }
  return [...byBasename.values()].toSorted((a, b) => a.relativePath.localeCompare(b.relativePath));
};

// Elsewhere the Codex home holds logs, databases and, on Windows, sockets that stat rejects.
const candidates = (root: SourceRoot) =>
  walkFiles(root, (relativePath) => rolloutPath.test(relativePath), {
    within: ["sessions", "archived_sessions"],
    maxDepth: 4,
  });

export const codexSource: SourceProvider = {
  id: "codex",
  roots,
  candidates,
  discover: Effect.fn("Codex.discover")(function* (root: SourceRoot) {
    const files = yield* candidates(root);
    // Checking a compressed head would decompress every finished rollout on every scan. Codex only
    // compresses rollouts it wrote, so the name is enough.
    const checked = yield* Effect.forEach(
      liveFirst(files),
      (file) =>
        isCompressed(file)
          ? Effect.succeed({ file, accepted: true })
          : Effect.map(isRollout(file.absolutePath), (accepted) => ({ file, accepted })),
      { concurrency: 8 },
    );
    return checked.flatMap(({ accepted, file }): ReadonlyArray<SourceDescriptor> => {
      if (!accepted) return [];
      const descriptor = { kind: "jsonl", root, relativePath: uncompressedPath(file) } as const;
      return [isCompressed(file) ? { ...descriptor, compression: "zstd" } : descriptor];
    });
  }),
};
