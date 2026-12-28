import { isExcludedPath, type SourceRoot } from "@aqt/turnstash-core";
import { Effect, FileSystem, Order, Path } from "effect";

interface WalkOptions {
  readonly maxDepth?: number;
  readonly within?: ReadonlyArray<string>;
}

export interface WalkedFile {
  readonly relativePath: string;
  readonly absolutePath: string;
}

/** The entries of a directory in a stable order, none when it does not exist. */
const listEntries = Effect.fn("Sources.listEntries")(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  const entries = yield* fs
    .readDirectoryEntries(path)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
  return entries.toSorted((a, b) => Order.String(a.name, b.name));
});

export const listDirectory = (path: string) =>
  listEntries(path).pipe(Effect.map((entries) => entries.map(({ name }) => name)));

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
    for (const { name, type: listed } of yield* listEntries(
      path.join(root.path, directory.relativePath),
    )) {
      if (skippedDirectories.has(name) || isExcludedPath(name)) continue;
      const relativePath =
        directory.relativePath === "" ? name : `${directory.relativePath}/${name}`;
      const absolutePath = path.join(root.path, relativePath);
      // Links need a stat for what they point to.
      const type =
        listed === "File" || listed === "Directory"
          ? listed
          : yield* fs.stat(absolutePath).pipe(
              Effect.map((info) => info.type),
              Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)),
            );
      if (type === "Directory") {
        directories.push({ relativePath, depth: directory.depth + 1 });
      } else if (type === "File" && accept(relativePath)) {
        files.push({ relativePath, absolutePath });
      }
    }
  }
  return files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
});
