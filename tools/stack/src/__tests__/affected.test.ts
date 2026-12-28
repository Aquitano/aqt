import { expect, test } from "bun:test";

import { affectedPackages, type WorkspacePackage } from "../affected.ts";

const pkg = (dir: string, dependencies: string[] = [], hasTests = true): WorkspacePackage => ({
  name: dir,
  dir,
  dependencies,
  hasTests,
});
const packages = [
  pkg("packages/ts/ui", [], false),
  pkg("apps/stash", [], false),
  pkg("apps/stash/core"),
  pkg("apps/stash/providers", ["apps/stash/core"]),
  pkg("apps/stash/server", ["apps/stash/providers"]),
  pkg("apps/stash/web", ["packages/ts/ui"]),
  pkg("apps/gallery"),
  pkg("apps/gallery/db", [], false),
  pkg("apps/bank/webui"),
  pkg("tools/stack"),
];
const everything = packages.filter(({ hasTests }) => hasTests).map(({ dir }) => dir);
const select = (...files: string[]) => affectedPackages(packages, files).map(({ dir }) => dir);

test("a change reaches its package and everything that depends on it", () => {
  expect(select("apps/stash/web/src/app.tsx")).toEqual(["apps/stash/web"]);
  expect(select("apps/stash/providers/test/fixtures/a.jsonl")).toEqual([
    "apps/stash/providers",
    "apps/stash/server",
  ]);
  expect(select("apps/stash/core/src/index.ts")).toEqual([
    "apps/stash/core",
    "apps/stash/providers",
    "apps/stash/server",
  ]);
  expect(select("packages/ts/ui/src/button.tsx")).toEqual(["apps/stash/web"]);
});

test("a package without a test script is covered by the closest one above it", () => {
  expect(select("apps/gallery/db/src/schema.ts")).toEqual(["apps/gallery"]);
});

test("an app's own files reach every package in the app", () => {
  const stash = everything.filter((dir) => dir.startsWith("apps/stash/"));
  expect(select("apps/stash/bunfig.toml")).toEqual(stash);
  expect(select("apps/bank/internal/server/api.go")).toEqual(["apps/bank/webui"]);
});

test("a file outside every app and package selects everything", () => {
  for (const file of ["bun.lock", "mise.toml", "vite.config.ts", ".github/workflows/ts.yml"]) {
    expect(select("apps/stash/web/src/app.tsx", file)).toEqual(everything);
  }
  expect(select("tools/stack/src/test-packages.ts")).toEqual(everything);
  expect(select()).toEqual([]);
});
