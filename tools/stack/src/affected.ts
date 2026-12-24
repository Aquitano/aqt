export interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly dependencies: readonly string[];
  readonly hasTests: boolean;
}

const isInside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

function owner(path: string, packages: readonly WorkspacePackage[]): WorkspacePackage | undefined {
  return packages
    .filter((candidate) => isInside(path, candidate.dir))
    .toSorted((a, b) => b.dir.length - a.dir.length)[0];
}

/** The package whose `test` script covers this path: its own package or the closest one above it. */
export const testOwner = (path: string, packages: readonly WorkspacePackage[]) =>
  owner(
    path,
    packages.filter((candidate) => candidate.hasTests),
  );

/**
 * The packages to test for these changed files. A file outside every app and package, such as the
 * lockfile, the toolchain or CI config, selects all of them, and so does this selector itself.
 */
export function affectedPackages(
  packages: readonly WorkspacePackage[],
  changedFiles: readonly string[],
): readonly WorkspacePackage[] {
  const everything = packages.filter((candidate) => candidate.hasTests);
  const reached = new Set<WorkspacePackage>();
  for (const file of changedFiles) {
    const dir = owner(file, packages)?.dir ?? /^apps\/[^/]+(?=\/)/.exec(file)?.[0];
    if (dir === undefined || isInside(file, "tools/stack")) return everything;
    for (const candidate of packages) if (isInside(candidate.dir, dir)) reached.add(candidate);
  }
  // A Set visits members added while iterating, so this follows dependents of dependents.
  for (const { name } of reached) {
    for (const candidate of packages) {
      if (candidate.dependencies.includes(name)) reached.add(candidate);
    }
  }
  const selected = new Set([...reached].map(({ dir }) => testOwner(dir, packages)));
  return everything.filter((candidate) => selected.has(candidate));
}
