// Runs the `test` script of every workspace package, or with TEST_SINCE set to a Git revision, only
// of the packages that changes since then reach. Arguments limit both to a directory, and one that
// starts with ! leaves a directory out.
//
// `bun test --changed` is no substitute: it does not follow imports into other workspace packages.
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

const paths = (output: string) => output.split("\0").filter(Boolean);

/** Committed, uncommitted and untracked changes, or undefined when Git cannot list them. */
async function changedFiles(since: string): Promise<string[] | undefined> {
  const committed = await $`git diff --name-only --no-renames -z --merge-base ${since} --`
    .cwd(WORKSPACE_ROOT)
    .quiet()
    .nothrow();
  const untracked = await $`git ls-files --others --exclude-standard -z`
    .cwd(WORKSPACE_ROOT)
    .quiet()
    .nothrow();
  if (committed.exitCode !== 0 || untracked.exitCode !== 0) return undefined;
  return [...paths(committed.text()), ...paths(untracked.text())];
}

const packages = await workspacePackages();
const testFiles =
  await $`git ls-files --cached --others --exclude-standard -z -- '*.test.ts' '*.test.tsx'`
    .cwd(WORKSPACE_ROOT)
    .text();
const uncovered = paths(testFiles).filter((path) => testOwner(path, packages) === undefined);
if (uncovered.length > 0) {
  throw new Error(`No package.json with a test script covers:\n${uncovered.join("\n")}`);
}

const since = process.env["TEST_SINCE"];
const changed = since ? await changedFiles(since) : undefined;
if (since && !changed) console.warn(`Cannot compare with ${since}, so every test runs.`);

const scopes = process.argv.slice(2);
const excluded = scopes.filter((scope) => scope.startsWith("!")).map((scope) => scope.slice(1));
const included = scopes.filter((scope) => !scope.startsWith("!"));
const covers = (dirs: readonly string[], path: string) =>
  dirs.some((dir) => `${path}/`.startsWith(`${dir}/`));
const selected = (
  changed ? affectedPackages(packages, changed) : packages.filter(({ hasTests }) => hasTests)
).filter(({ dir }) => (included.length === 0 || covers(included, dir)) && !covers(excluded, dir));

if (selected.length === 0) {
  console.log(`No tests are affected by the changes since ${since}.`);
} else {
  const names = selected.map(({ name }) => name);
  console.log(`Testing ${names.join(", ")}`);
  const filters = names.flatMap((name) => ["--filter", name]);
  // One at a time: tests with a time limit fail when the suites compete for the CPU.
  const { exitCode } = await $`bun run --sequential --no-exit-on-error ${filters} test`
    .cwd(WORKSPACE_ROOT)
    .nothrow();
  process.exitCode = exitCode;
}
