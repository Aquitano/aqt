import { statSync } from "node:fs";
import { join } from "node:path";

import {
  filePathOf,
  type HostEnv,
  providerLabels,
  type SourceProvider,
  type SourceRoot,
} from "@aqt/turnstash-core";
import { Effect, Result } from "effect";

import { Providers } from "./providers.ts";
import { bold, count, dim, formatBytes, mark, table } from "./ui.ts";

const sourceFiles = Effect.fn("Storage.sourceFiles")(function* (
  source: SourceProvider,
  root: SourceRoot,
) {
  if (source.candidates) return (yield* source.candidates(root)).map((file) => file.absolutePath);
  return (yield* source.discover(root)).map((file) => join(file.root.path, filePathOf(file)));
});

export const storageReport = Effect.fn("Storage.report")(function* (
  host: HostEnv,
  stateDb: string,
) {
  const { sources } = yield* Providers;
  const warnings: Array<string> = [];
  const rows: Array<Array<string>> = [];
  const seen = new Set<string>();
  const row = (label: string, files: number, bytes: number) =>
    rows.push([label, count(files, "file"), formatBytes(bytes)]);

  const measure = (label: string, paths: Iterable<string>, optional = false) => {
    let files = 0;
    let bytes = 0;
    let skipped = 0;
    for (const path of paths) {
      try {
        const info = statSync(path, { bigint: true, throwIfNoEntry: false });
        if (!info && optional) continue;
        if (!info?.isFile()) {
          skipped++;
          continue;
        }
        const key = info.ino === 0n ? path : `${info.dev}:${info.ino}`;
        if (seen.has(key)) continue;
        seen.add(key);
        files++;
        bytes += Number(info.size);
      } catch {
        skipped++;
      }
    }
    if (skipped > 0) warnings.push(`${mark.warn} Skipped ${count(skipped, "file")} for ${label}`);
    return { files, bytes };
  };

  const db = measure("Agent database", [stateDb], true);
  const sidecars = measure(
    "SQLite sidecars",
    [`${stateDb}-wal`, `${stateDb}-shm`, `${stateDb}-journal`],
    true,
  );
  let providerFiles = 0;
  let providerBytes = 0;
  for (const source of sources) {
    const label = providerLabels[source.id];
    const paths = new Set<string>();
    for (const root of source.roots(host)) {
      const found = yield* sourceFiles(source, root).pipe(Effect.result);
      if (Result.isFailure(found)) {
        warnings.push(`${mark.warn} Skipped one source directory for ${label}`);
        continue;
      }
      for (const path of found.success) paths.add(path);
    }
    const { files, bytes } = measure(label, paths);
    if (files > 0) row(label, files, bytes);
    providerFiles += files;
    providerBytes += bytes;
  }
  row(bold("Provider total"), providerFiles, providerBytes);
  row("Agent database", db.files, db.bytes);
  row("SQLite sidecars", sidecars.files, sidecars.bytes);
  row(bold("Agent total"), db.files + sidecars.files, db.bytes + sidecars.bytes);
  return [
    ...table(rows, ["left", "right", "right"]),
    dim("Logical sizes of matching files only. Allocated disk space may differ."),
    ...warnings,
  ];
});
