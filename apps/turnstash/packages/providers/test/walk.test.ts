import { expect, test } from "bun:test";
import { join } from "node:path";

import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, FileSystem, Result } from "effect";
import { systemError } from "effect/PlatformError";

import { walkFiles } from "../src/walk.ts";
import { withFiles } from "./support.ts";

/** Walks with some file system calls replaced, given the real ones. */
const walkWith = (
  replace: (fs: FileSystem.FileSystem) => Partial<FileSystem.FileSystem>,
  ...[root, accept, options]: Parameters<typeof walkFiles>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const files = yield* walkFiles(root, accept, options).pipe(
      Effect.provideService(FileSystem.FileSystem, { ...fs, ...replace(fs) }),
    );
    return files.map((file) => file.relativePath);
  }).pipe(Effect.provide(BunServices.layer));

const everything = () => true;

test("walking prunes excluded directories and depth before reading them", () =>
  withFiles(
    Object.fromEntries(
      [
        "session.jsonl",
        "auth.json",
        "node_modules/skip.jsonl",
        ".git/skip.jsonl",
        "deep/child/skip.jsonl",
      ].map((name) => [name, "{}"]),
    ),
    async (path) => {
      const visited: Array<string> = [];
      const recording = (fs: FileSystem.FileSystem) => ({
        readDirectoryEntries: (directory: string) => {
          visited.push(directory);
          return fs.readDirectoryEntries(directory);
        },
      });
      const walk = walkWith(recording, { path, label: "test" }, everything, { maxDepth: 1 });
      expect(await Effect.runPromise(walk)).toEqual(["session.jsonl"]);
      expect(visited).toEqual([path]);
    },
  ));

const statError = (tag: "NotFound" | "PermissionDenied", path: string) =>
  systemError({ _tag: tag, module: "FileSystem", method: "stat", pathOrDescriptor: path });

test("walking skips vanished files but preserves permission errors", async () => {
  const discover = (tag: "NotFound" | "PermissionDenied") =>
    walkWith(
      () => ({
        readDirectoryEntries: () =>
          Effect.succeed([{ name: "session", type: "SymbolicLink" as const }]),
        stat: () => Effect.fail(statError(tag, "/root/session")),
      }),
      { path: "/root", label: "test" },
      everything,
    );
  expect(await Effect.runPromise(discover("NotFound"))).toEqual([]);
  const denied = await Effect.runPromise(discover("PermissionDenied").pipe(Effect.result));
  expect(Result.isFailure(denied) && denied.failure._tag).toBe("PlatformError");
});

test("walking within subdirectories never stats the rest of the root", () =>
  withFiles(
    { "sessions/a.jsonl": "{}", "daemon/updater.sock": "{}", "history.jsonl": "{}" },
    async (path) => {
      const walk = walkWith(
        (fs) => ({
          stat: (file) =>
            file.startsWith(join(path, "sessions"))
              ? fs.stat(file)
              : Effect.fail(statError("PermissionDenied", file)),
        }),
        { path, label: "test" },
        everything,
        { within: ["sessions", "archived_sessions"] },
      );
      expect(await Effect.runPromise(walk)).toEqual(["sessions/a.jsonl"]);
    },
  ));
