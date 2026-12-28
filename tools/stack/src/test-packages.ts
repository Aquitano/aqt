// Runs the `test` script of every workspace package, or with TEST_SINCE set to a Git revision, only
// of the packages that changes since then reach. Arguments limit both to a directory, and one that
// starts with ! leaves a directory out.
//
// `bun test --changed` is no substitute: it does not follow imports into other workspace packages.
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { type } from "arktype";
import { $ } from "bun";

import { affectedPackages, testOwner, type WorkspacePackage } from "./affected.ts";
import { WORKSPACE_ROOT } from "./pipeline.ts";
import { packageManifest } from "./shell.ts";

const rootManifest = type({ workspaces: { packages: "string[]" } });
const namedManifest = packageManifest.and({ name: "string" });

const manifestFile = (path: string) => Bun.file(resolve(WORKSPACE_ROOT, path));

async function workspacePackages(): Promise<WorkspacePackage[]> {
  const root = rootManifest.assert(await manifestFile("package.json").json());
  const manifests = root.workspaces.packages.flatMap((pattern) =>
    Array.from(new Bun.Glob(`${pattern}/package.json`).scanSync(WORKSPACE_ROOT)),
  );
  return Promise.all(
    [...new Set(manifests)].map(async (path) => {
      const manifest = namedManifest.assert(await manifestFile(path).json());
      return {
        name: manifest.name,
        dir: dirname(path).replaceAll("\\", "/"),
        dependencies: Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }),
        hasTests: manifest.scripts?.["test"] !== undefined,
      };
    }),
  );
}

/** The paths a Git command lists, or undefined when it fails. */
async function gitPaths(command: string): Promise<string[] | undefined> {
  const { exitCode, stdout } = await $`git ${command.split(" ")}`
    .cwd(WORKSPACE_ROOT)
    .quiet()
    .nothrow();
  return exitCode === 0 ? stdout.toString().split("\0").filter(Boolean) : undefined;
}

/** Committed, uncommitted and untracked changes, or undefined when Git cannot list them. */
async function changedFiles(since: string): Promise<string[] | undefined> {
  const tracked = await gitPaths(`diff --name-only --no-renames -z --merge-base ${since} --`);
  const untracked = await gitPaths("ls-files --others --exclude-standard -z");
  return tracked && untracked && [...tracked, ...untracked];
}

const scopes = process.argv.slice(2);
const excluded = scopes.filter((scope) => scope.startsWith("!")).map((scope) => scope.slice(1));
const included = scopes.filter((scope) => !scope.startsWith("!"));
const covers = (dirs: readonly string[], path: string) =>
  dirs.some((dir) => `${path}/`.startsWith(`${dir}/`));
const inScope = (path: string) =>
  (included.length === 0 || covers(included, path)) && !covers(excluded, path);

const packages = await workspacePackages();
const testFiles = await gitPaths(
  "ls-files --cached --others --exclude-standard -z -- *.test.ts *.test.tsx",
);
const uncovered = (testFiles ?? []).filter(
  (path) =>
    inScope(path) && !testOwner(path, packages) && existsSync(resolve(WORKSPACE_ROOT, path)),
);
if (uncovered.length > 0) {
  throw new Error(`No package.json with a test script covers:\n${uncovered.join("\n")}`);
}

const since = process.env["TEST_SINCE"];
const changed = since ? await changedFiles(since) : undefined;
if (since && !changed) console.warn(`Cannot compare with ${since}, so every test runs.`);

const candidates = changed
  ? affectedPackages(packages, changed)
  : packages.filter(({ hasTests }) => hasTests);
const names = candidates.filter(({ dir }) => inScope(dir)).map(({ name }) => name);

if (names.length === 0) {
  console.log(`No tests are affected by the changes since ${since}.`);
} else {
  console.log(`Testing ${names.join(", ")}`);
  const filters = names.flatMap((name) => ["--filter", name]);
  // One at a time: tests with a time limit fail when the suites compete for the CPU.
  const { exitCode } = await $`bun run --sequential --no-exit-on-error ${filters} test`
    .cwd(WORKSPACE_ROOT)
    .nothrow();
  process.exitCode = exitCode;
}
