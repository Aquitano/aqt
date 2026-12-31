import { expect, test } from "bun:test";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { writeScheduledSync } from "../src/schedule.ts";
import { run, runCli, withDirectory } from "./support.ts";

test("scheduled sync preserves selected paths, excludes credentials, and propagates the exit code", () =>
  withDirectory(async (directory) => {
    const windows = process.platform === "win32";
    const configDir = join(
      directory,
      windows ? "config with spaces & $ %" : 'config with spaces " & $ %',
    );
    const source = join(directory, "fake agent.js");
    await writeFile(
      source,
      `console.log(JSON.stringify({ args: process.argv.slice(2), env: process.env }))\nprocess.exit(17)\n`,
    );
    const environment = {
      TURNSTASH_CONFIG_DIR: configDir,
      TURNSTASH_STATE_DIR: join(directory, "state"),
      CODEX_HOME: join(directory, "codex"),
      CLAUDE_CONFIG_DIRS: `${directory}/claude-a,${directory}/claude-b`,
      OMP_SESSIONS_DIR: join(directory, "omp"),
      PATH: "/custom/bin",
      ADMIN_TOKEN: "must-not-be-saved",
      OPENAI_API_KEY: "must-not-be-saved-either",
    };
    const command = await run(
      writeScheduledSync(
        { os: windows ? "win32" : "linux", home: directory, env: environment },
        [process.execPath, source],
        15,
      ),
    );
    const [, , ...args] = command;
    const result = await runCli(directory, args, { PATH: "/missing", CODEX_HOME: "/wrong" });
    expect(result.exitCode).toBe(17);
    const captured = JSON.parse(result.stdout);
    expect(captured.args).toEqual(["sync"]);
    expect(captured.env).toMatchObject({
      HOME: directory,
      TURNSTASH_CONFIG_DIR: environment.TURNSTASH_CONFIG_DIR,
      TURNSTASH_STATE_DIR: environment.TURNSTASH_STATE_DIR,
      CODEX_HOME: environment.CODEX_HOME,
      CLAUDE_CONFIG_DIRS: environment.CLAUDE_CONFIG_DIRS,
      OMP_SESSIONS_DIR: environment.OMP_SESSIONS_DIR,
      PATH: environment.PATH,
    });
    expect(captured.env.ADMIN_TOKEN).toBeUndefined();
    expect(captured.env.OPENAI_API_KEY).toBeUndefined();
    const file = join(configDir, "config.json.schedule.json");
    expect(await readFile(file, "utf8")).not.toContain("must-not-be-saved");
    if (!windows) expect((await stat(file)).mode & 0o777).toBe(0o600);
  }));

// Windows runs no script in place of schtasks, and the real one would add a task to this machine.
test.skipIf(process.platform === "win32")(
  "schedule status tells whether the installed schedule is on",
  () =>
    withDirectory(async (directory) => {
      const programs = join(directory, "programs");
      await mkdir(programs);
      for (const name of ["systemctl", "launchctl"]) {
        await writeFile(
          join(programs, name),
          `#!/bin/sh
case "$*" in
*"enable --now"* | bootstrap*) echo > "${directory}/on" ;;
*disable* | bootout*) rm -f "${directory}/on" ;;
*is-* | print*) [ -f "${directory}/on" ] ;;
esac
`,
          { mode: 0o755 },
        );
      }
      const config = join(directory, "config");
      const schedule = (...command: ReadonlyArray<string>) =>
        runCli(directory, ["schedule", ...command], {
          PATH: `${programs}:${process.env["PATH"]}`,
          XDG_CONFIG_HOME: join(directory, "xdg"),
        });
      const unconnected = await schedule("install");
      expect(unconnected.exitCode).toBe(1);
      expect(unconnected.stderr).toContain("turnstash connect");

      const pasted =
        "--server https://turnstash.invalid --machine-id d4aa4082-eaf3-4de6-acb0-23985c26d539 --token fixture\r";
      await runCli(directory, ["connect"], {}, pasted);
      await writeFile(join(config, "config.json.schedule.js"), "");
      expect((await schedule("status")).exitCode).toBe(1);
      expect((await schedule("install")).exitCode).toBe(0);
      expect((await schedule("status")).exitCode).toBe(0);
      expect((await schedule("status", "--every", "15m")).exitCode).toBe(0);
      expect((await schedule("status", "--every", "1h")).exitCode).toBe(1);
      expect((await readdir(config)).toSorted()).toEqual([
        "config.json",
        "config.json.schedule.json",
      ]);
      await schedule("uninstall");
      expect((await schedule("status")).exitCode).toBe(1);
      expect(await readdir(config)).toEqual(["config.json"]);
    }),
);
