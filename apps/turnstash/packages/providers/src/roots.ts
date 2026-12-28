import type { HostEnv, SourceRoot } from "@aqt/turnstash-core";

import { uniqueBy } from "./build.ts";

export const joinFrom = (host: HostEnv, base: string, ...segments: ReadonlyArray<string>): string =>
  [base.replace(/[\\/]+$/, ""), ...segments].join(host.os === "win32" ? "\\" : "/");

export const distinctRoots = (roots: ReadonlyArray<SourceRoot>): ReadonlyArray<SourceRoot> =>
  uniqueBy(roots, (root) => root.path.replaceAll("\\", "/").replace(/\/+$/, ""));
