import { isExcludedPath, type SourceRoot } from "@aqt/turnstash-core";
import { Effect, FileSystem, Option, Order, Path } from "effect";

interface WalkOptions {
  readonly maxDepth?: number;
  readonly within?: ReadonlyArray<string>;
}

export interface WalkedFile {
  readonly relativePath: string;
  readonly absolutePath: string;
}

/** The names in a directory in a stable order, none when it does not exist. */
export const listDirectory = Effect.fn("Sources.listDirectory")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs
    .readDirectory(path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
  return entries.toSorted(Order.String);
});

const skippedDirectories = new Set(["node_modules", ".git"]);

export const walkFiles = Effect.fn("Sources.walkFiles")(function* (
  root: SourceRoot,
  accept: (relativePath: string) => boolean,
  { maxDepth = 12, within = [""] }: WalkOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<WalkedFile> = [];
  const directories = within.map((relativePath) => ({ relativePath, depth: 0 }));
  while (directories.length > 0) {
    const directory = directories.pop();
    if (directory === undefined || directory.depth >= maxDepth) continue;
    for (const entry of yield* listDirectory(path.join(root.path, directory.relativePath))) {
      if (skippedDirectories.has(entry) || isExcludedPath(entry)) continue;
      const relativePath =
        directory.relativePath === "" ? entry : `${directory.relativePath}/${entry}`;
      const absolutePath = path.join(root.path, relativePath);
      const info = yield* fs.stat(absolutePath).pipe(
        Effect.map(Option.some),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(Option.none())),
      );
      if (Option.isNone(info)) continue;
      if (info.value.type === "Directory") {
        directories.push({ relativePath, depth: directory.depth + 1 });
      } else if (info.value.type === "File" && accept(relativePath)) {
        files.push({ relativePath, absolutePath });
      }
    }
  }
  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
});
