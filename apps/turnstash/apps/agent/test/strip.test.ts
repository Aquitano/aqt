import { expect, test } from "bun:test";
import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Schema } from "effect";

import { runCli, withDirectory } from "./support.ts";

type Fields = Readonly<Record<string, Schema.Json>>;

const session = "0b6f3a52-6f0e-4d55-9a53-0c6f6c1f2a11";
const png = Buffer.concat([
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
    "base64",
  ),
  Buffer.alloc(3000, 7),
]).toString("base64");
const long = (word: string) => `${word}-start ${"x".repeat(5000)} ${word}-end`;
const lines = (records: ReadonlyArray<unknown>) =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");

const writeOld = async (path: string, content: string | Uint8Array) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  const old = new Date("2026-01-02T03:04:05.000Z");
  await utimes(path, old, old);
};
const strip = (directory: string, ...args: ReadonlyArray<string>) =>
  runCli(directory, ["strip", ...args], {
    CLAUDE_CONFIG_DIR: join(directory, "copies/claude"),
    CODEX_HOME: join(directory, "copies/codex"),
  });

const call = (id: string, name: string, input: Fields) => ({
  type: "assistant",
  uuid: `a-${id}`,
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
});
const result = (id: string, content: unknown, rest: Fields = {}) => ({
  type: "user",
  uuid: `u-${id}`,
  parentUuid: `a-${id}`,
  message: {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: id, content, ...rest }],
  },
});
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: png } };

const claudeRecords = [
  {
    type: "user",
    uuid: "owner",
    message: {
      role: "user",
      content: [
        { type: "text", text: long("ask") },
        { ...image, source: { ...image.source, data: `${png.slice(0, -8)}AAAAAAAA` } },
      ],
    },
  },
  call("read", "Read", { file_path: "/a.ts" }),
  {
    ...result("read", long("file")),
    toolUseResult: { type: "text", file: { content: long("file") } },
  },
  call("run", "Bash", { command: "make test" }),
  result("run", long("run")),
  call("fail", "Bash", { command: "cat missing" }),
  result("fail", long("fail"), { is_error: true }),
  call("late", "Read", { file_path: "/tmp/claude/tasks/b1.output" }),
  result("late", long("late")),
  call("see", "Read", { file_path: "/a.png" }),
  result("see", [image]),
  call("ask", "AskUserQuestion", {}),
  result("ask", long("answer")),
];

test("strips old Claude output, and keeps what the owner wrote, failures and damaged lines", async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, `copies/claude/projects/p/${session}.jsonl`);
    const damaged = '{"type":"user","message":{"content":[{"type":"tool_result"\n';
    const original = lines(claudeRecords) + damaged;
    await writeOld(path, original);

    const preview = await strip(directory);
    expect(preview.exitCode).toBe(0);
    expect(await Bun.file(path).text()).toBe(original);

    expect((await strip(directory, "--apply", "--unsynced")).exitCode).toBe(0);
    const text = await Bun.file(path).text();
    expect(text.endsWith(damaged)).toBe(true);
    for (const kept of ["ask-start", "run-end", "fail-start", "late-end", "answer-start"])
      expect(text).toContain(kept);
    for (const gone of ["file-start", "file-end", "run-start", "late-start", png])
      expect(text).not.toContain(gone);
    expect((await stat(path)).mtime.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(await readdir(dirname(path))).toEqual([`${session}.jsonl`]);

    const key = /turnstash image ([0-9a-f]{16})/.exec(text)?.[1] ?? "";
    const shown = await runCli(directory, ["image", key]);
    expect(await Bun.file(shown.stdout.trim()).exists()).toBe(true);

    await strip(directory, "--apply", "--unsynced");
    expect(await Bun.file(path).text()).toBe(text);
  });
});

test("keeps the length of a compressed Codex session, whose turns Codex finds by byte offset", async () => {
  await withDirectory(async (directory) => {
    const path = join(
      directory,
      `copies/codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-${session}.jsonl.zst`,
    );
    const item = (payload: Fields, ordinal: number) => ({
      ordinal,
      type: "response_item",
      payload,
    });
    const original = lines([
      { ordinal: 0, type: "session_meta", payload: { id: session } },
      item(
        { type: "function_call", call_id: "c", name: "shell", arguments: '{"command":"make"}' },
        1,
      ),
      item({ type: "function_call_output", call_id: "c", output: long("run") }, 2),
    ]);
    await writeOld(path, Bun.zstdCompressSync(original));
    expect((await strip(directory, "--apply", "--unsynced")).exitCode).toBe(0);
    const text = Buffer.from(Bun.zstdDecompressSync(await Bun.file(path).bytes())).toString();
    expect(text).not.toContain("run-start");
    expect(text).toContain("run-end");
    expect(text.split("\n").map((line) => line.length)).toEqual(
      original.split("\n").map((line) => line.length),
    );
  });
});

test("leaves a session alone that the server does not have", async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, `copies/claude/projects/p/${session}.jsonl`);
    await writeOld(path, lines(claudeRecords));
    const { stdout } = await strip(directory, "--apply");
    expect(stdout).toContain("not on the server yet: 1 file");
    expect(await Bun.file(path).text()).toBe(lines(claudeRecords));
  });
});

test("refuses to write into the folders of the agents themselves", async () => {
  await withDirectory(async (directory) => {
    const path = join(directory, `.claude/projects/p/${session}.jsonl`);
    await writeOld(path, lines(claudeRecords));
    const { exitCode, stderr } = await runCli(directory, ["strip", "--apply", "--unsynced"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("is a real session");
    expect(await Bun.file(path).text()).toBe(lines(claudeRecords));
  });
});
