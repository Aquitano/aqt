import { expect, test } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

import { runCli, withDirectory } from "./support.ts";

test("storage counts matching files and SQLite sidecars offline without opening the stores", () =>
  withDirectory(async (home) => {
    const codex = join(home, "private-codex");
    const antigravity = join(home, ".gemini/antigravity-cli");
    const logs = join(antigravity, "brain/private/.system_generated/logs");
    const db = join(home, "state", "agent.db");
    await Bun.write(join(home, "config", "config.json"), "invalid private config");
    await Bun.write(join(codex, "sessions/2026/10/10/rollout-private.jsonl"), "12");
    await Bun.write(join(codex, "archived_sessions", "rollout-private.jsonl.zst"), "123");
    await Bun.write(join(codex, "archived_sessions", "other.jsonl"), "ignore");
    await Bun.write(join(home, ".local/share/opencode/opencode.db"), "12345");
    await Bun.write(join(home, ".copilot/session-store.db"), "1234");
    await Bun.write(join(antigravity, "conversations/private.db"), "123");
    await Bun.write(join(antigravity, "conversations/private.db-wal"), "ignore");
    await Bun.write(join(logs, "transcript_full.jsonl"), "1234");
    await Bun.write(join(logs, "transcript.jsonl"), "12");
    await Bun.write(db, "invalid db");
    await Bun.write(`${db}-wal`, "123");
    await Bun.write(`${db}-shm`, "12");
    await Bun.write(`${db}-journal`, "1");

    const { exitCode, stdout, stderr } = await runCli(home, ["storage"], { CODEX_HOME: codex });
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stdout).toMatch(/Codex\s+2 files\s+5 bytes/);
    expect(stdout).toMatch(/OpenCode\s+1 file\s+5 bytes/);
    expect(stdout).toMatch(/GitHub Copilot\s+1 file\s+4 bytes/);
    expect(stdout).toMatch(/Antigravity\s+3 files\s+9 bytes/);
    expect(stdout).toMatch(/Provider total\s+7 files\s+23 bytes/);
    expect(stdout).toMatch(/Agent database\s+1 file\s+10 bytes/);
    expect(stdout).toMatch(/SQLite sidecars\s+3 files\s+6 bytes/);
    expect(stdout).toMatch(/Agent total\s+4 files\s+16 bytes/);
    expect(stdout).not.toContain("private");
    expect(stdout).not.toContain(home);
    expect(await Bun.file(db).text()).toBe("invalid db");
  }));

test("storage warns about skipped files and leaves unenrolled agents alone", () =>
  withDirectory(async (home) => {
    const root = join(home, "private");
    await mkdir(join(root, "opencode-directory.db"), { recursive: true });
    await Bun.write(join(root, "opencode.db"), "123");
    const { exitCode, stdout, stderr } = await runCli(home, ["storage"], {
      OPENCODE_DATA_DIR: root,
    });
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(stdout).toMatch(/OpenCode\s+1 file\s+3 bytes/);
    expect(stdout).toContain("Skipped 1 file for OpenCode");
    expect(stdout).not.toContain("private");
    expect((await readdir(home)).filter((name) => name !== ".bun")).toEqual(["private"]);
  }));
