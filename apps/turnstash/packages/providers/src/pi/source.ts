import type { SourceDescriptor, SourceProvider } from "@aqt/turnstash-core";
import { Effect } from "effect";

import { distinctRoots, joinFrom } from "../roots.ts";
import { walkFiles } from "../walk.ts";

const products = [
  { label: "pi", envVar: "PI_SESSIONS_DIR", directory: ".pi" },
  { label: "omp", envVar: "OMP_SESSIONS_DIR", directory: ".omp" },
] as const;

// <root>/<project-slug>/<parent-session>/<agent>.jsonl is the deepest layout Pi and OMP write.
const layoutDepth = 3;

export const piSource: SourceProvider = {
  id: "pi",
  roots: (host) =>
    distinctRoots([
      ...products.flatMap(({ envVar, label }) => {
        const path = host.env[envVar];
        return path ? [{ path, label }] : [];
      }),
      ...products.map(({ directory, label }) => ({
        path: joinFrom(host, host.home, directory, "agent", "sessions"),
        label,
      })),
    ]),
  discover: (root) =>
    walkFiles(root, (relativePath) => relativePath.endsWith(".jsonl"), {
      maxDepth: layoutDepth,
    }).pipe(
      Effect.map((files) =>
        files.map(({ relativePath }): SourceDescriptor => ({ kind: "jsonl", root, relativePath })),
      ),
    ),
};
