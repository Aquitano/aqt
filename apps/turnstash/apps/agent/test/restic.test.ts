import { expect, test } from "bun:test";
import { existsSync, realpathSync, watch } from "node:fs";
import { mkdir, readFile, readdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Schema } from "effect";

import { withDirectory } from "./support.ts";

const script = join(import.meta.dir, "../src/restic.ts");
const fullId = /^[a-f0-9]{64}$/;

function commands(directory: string) {
  const cwd = realpathSync(directory);
  const repository = join(cwd, "private-repository");
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    XDG_CACHE_HOME: cwd,
    PATH: process.env.PATH,
    RESTIC_REPOSITORY: repository,
    RESTIC_PASSWORD: "private-test-password",
  };
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([process.execPath, script, ...args], { cwd, env });
    const stdout = result.stdout.toString().trim();
    const stderr = result.stderr.toString();
    expect(stdout + stderr).not.toContain("private-");
    return { exit: result.exitCode, stdout, stderr };
  };
  return { cwd, env, repository, run };
}

test("recovery requires an exact snapshot and refuses an existing file", () =>
  withDirectory(async (directory) => {
    const { run } = commands(directory);
    const path = join(directory, "session.jsonl");
    await writeFile(path, "keep me");
    expect(run("restore", "latest", "out.jsonl").stderr).toContain("full Restic snapshot ID");
    expect(run("restore", "a".repeat(64), "session.jsonl").stderr).toContain("unused output path");
    expect(await readFile(path, "utf8")).toBe("keep me");
  }));

test.skipIf(process.platform === "win32")("session paths cannot follow symlinks", () =>
  withDirectory(async (directory) => {
    const { run } = commands(directory);
    await writeFile(join(directory, "original.jsonl"), "private-data");
    await symlink("original.jsonl", join(directory, "alias.jsonl"));
    await symlink(directory, join(directory, "alias"));
    expect(run("backup", "alias.jsonl").stderr).toContain("original session file");
    expect(run("backup", "alias/../original.jsonl").stderr).toContain("without symlinks");
    expect(run("restore", "a".repeat(64), "alias/out.jsonl").stderr).toContain("without symlinks");
    expect(existsSync(join(directory, "out.jsonl"))).toBe(false);
  }),
);

test.skipIf(!Bun.which("restic"))(
  "an absent repository stays absent, then two same-size sessions with equal mtimes restore independently",
  () =>
    withDirectory(async (directory) => {
      const { cwd, env, repository, run } = commands(directory);
      const source = join(cwd, "session with spaces.jsonl");
      const original = '{"type":"input_image","image_url":"data:image/png;base64,AQID"}\r\n';
      const changed = original.replace("AQID", "BAUG");
      await writeFile(source, original);
      await utimes(source, 1000, 1000);
      expect(run("backup", source)).toMatchObject({ exit: 1, stdout: "" });
      expect(existsSync(repository)).toBe(false);
      expect(Bun.spawnSync(["restic", "init"], { cwd, env }).exitCode).toBe(0);
      const first = run("backup", source);
      expect(first.stdout).toMatch(fullId);
      await writeFile(source, changed);
      await utimes(source, 1000, 1000);
      const second = run("backup", source);
      expect(second.stdout).toMatch(fullId);
      expect(run("restore", first.stdout, "first.jsonl").exit).toBe(0);
      expect(run("restore", second.stdout, "second.jsonl").exit).toBe(0);
      expect(await readFile(join(cwd, "first.jsonl"), "utf8")).toBe(original);
      expect(await readFile(join(cwd, "second.jsonl"), "utf8")).toBe(changed);
      expect(await readFile(source, "utf8")).toBe(changed);
      if (process.platform !== "win32") {
        expect((await stat(join(cwd, "first.jsonl"))).mode & 0o777).toBe(0o600);
      }
    }),
  60_000,
);

const summary = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ snapshot_id: Schema.String })),
);

test.skipIf(!Bun.which("restic"))(
  "compressed backups keep the project path private and restore the original zstd bytes",
  () =>
    withDirectory(async (directory) => {
      const { cwd, env, run } = commands(directory);
      expect(Bun.spawnSync(["restic", "init"], { cwd, env }).exitCode).toBe(0);
      const source = join(directory, "private-project", "session.jsonl.zst");
      const bytes = Bun.zstdCompressSync(Buffer.from('{"text":"private-data"}\n'));
      await Bun.write(source, bytes);
      const { stdout: id } = run("backup", source);
      expect(id).toMatch(fullId);
      const stored = Bun.spawnSync(["restic", "cat", "snapshot", id], { cwd, env });
      if (process.platform !== "win32") {
        expect(JSON.parse(stored.stdout.toString())).toMatchObject({ paths: [source] });
      }
      expect(run("restore", id, "wrong.jsonl").exit).toBe(1);
      expect(existsSync(join(cwd, "wrong.jsonl"))).toBe(false);
      expect(run("restore", id, "copy.jsonl.zst").exit).toBe(0);
      expect(await readFile(join(cwd, "copy.jsonl.zst"))).toEqual(Buffer.from(bytes));
    }),
  30_000,
);

test.skipIf(!Bun.which("restic") || process.platform === "win32")(
  "interrupting a restore after it creates the staging file leaves the directory empty",
  () =>
    withDirectory(async (directory) => {
      const { cwd, env, run } = commands(directory);
      expect(Bun.spawnSync(["restic", "init"], { cwd, env }).exitCode).toBe(0);
      await writeFile(join(cwd, "session.jsonl"), '{"text":"private-data"}\n');
      const { stdout: id } = run("backup", "session.jsonl");
      const recovery = join(cwd, "recovery");
      await mkdir(recovery);
      const child = Bun.spawn([process.execPath, script, "restore", id, "recovery/copy.jsonl"], {
        cwd,
        env,
        stderr: "pipe",
      });
      const watcher = watch(recovery, () => {
        watcher.close();
        child.kill("SIGINT");
      });
      try {
        expect(await child.exited).toBe(1);
        expect(await new Response(child.stderr).text()).toContain("interrupted");
        expect(await readdir(recovery)).toEqual([]);
      } finally {
        watcher.close();
      }
    }),
  30_000,
);

test.skipIf(!Bun.which("restic"))(
  "a checksum mismatch leaves no recovered or temporary file",
  () =>
    withDirectory(async (directory) => {
      const { cwd, env, run } = commands(directory);
      expect(Bun.spawnSync(["restic", "init"], { cwd, env }).exitCode).toBe(0);
      const bad = Bun.spawnSync(
        [
          "restic",
          "backup",
          "--quiet",
          "--json",
          "--stdin",
          "--stdin-filename",
          "session.jsonl",
          "--tag",
          "turnstash",
          "--tag",
          `sha256:${"0".repeat(64)}`,
        ],
        { cwd, env, stdin: Buffer.from("private-data") },
      );
      const output = join(cwd, "recovered");
      await mkdir(output);
      const id = summary(bad.stdout.toString()).snapshot_id;
      const result = run("restore", id, join(output, "out.jsonl"));
      expect(result.exit).toBe(1);
      expect(result.stderr).toContain("did not match");
      expect(await readdir(output)).toEqual([]);
    }),
  30_000,
);
