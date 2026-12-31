import { expect, test } from "bun:test";
import { closeSync, openSync, writeSync } from "node:fs";
import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { type HostEnv, MachineId } from "@aqt/turnstash-core";
import { normalizers, sourceProviders } from "@aqt/turnstash-providers";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Layer, type Schema } from "effect";

import { collect } from "../src/collect.ts";
import { type Providers, providersLayer } from "../src/providers.ts";
import { AgentState } from "../src/state.ts";
import { strip, swapFile } from "../src/strip/strip.ts";
import { withDirectory } from "./support.ts";

type Fields = Readonly<Record<string, Schema.Json>>;

const session = "0b6f3a52-6f0e-4d55-9a53-0c6f6c1f2a11";
const long = (word: string) => `${word}-start ${"x".repeat(5000)} ${word}-end`;
const picture = (fill: number) =>
  Buffer.concat([Buffer.from("iVBORw0KGgoAAAAN", "base64"), Buffer.alloc(3000, fill)]).toString(
    "base64",
  );
const image = (data: string) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data },
});
const lines = (records: ReadonlyArray<Fields>) =>
  records.map((record) => `${JSON.stringify(record)}\n`).join("");

const said = (uuid: string, content: Schema.Json) => ({
  type: "user",
  uuid,
  message: { role: "user", content },
});
const call = (id: string, name: string, input: Fields) => ({
  type: "assistant",
  uuid: `a-${id}`,
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
});
const result = (id: string, content: Schema.Json, rest: Fields = {}) => ({
  ...said(`u-${id}`, [{ type: "tool_result", tool_use_id: id, content, ...rest }]),
  toolUseResult: { content },
});
const damaged = '{"type":"user","message":{"content":[{"type":"tool_result"\n';
const claudeSession =
  lines([
    said("owner", [{ type: "text", text: long("ask") }, image(picture(1))]),
    call("run", "Bash", { command: "make test" }),
    result("run", long("run")),
    call("fail", "Bash", { command: "make lint" }),
    result("fail", long("fail"), { is_error: true }),
    call("see", "Read", { file_path: "/a.png" }),
    result("see", [image(picture(2))]),
    call("ask", "AskUserQuestion", {}),
    result("ask", long("answer")),
  ]) + damaged;
const codexSession = lines([
  { ordinal: 0, type: "session_meta", payload: { id: session } },
  {
    ordinal: 1,
    type: "response_item",
    payload: {
      type: "function_call",
      call_id: "c",
      name: "shell",
      arguments: '{"command":"make"}',
    },
  },
  {
    ordinal: 2,
    type: "response_item",
    payload: { type: "function_call_output", call_id: "c", output: long("run") },
  },
]);

const old = new Date("2026-01-02T03:04:05.000Z");
const writeOld = async (path: string, content: string | Uint8Array) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  await utimes(path, old, old);
};

const machine = (directory: string) => {
  const host: HostEnv = { os: "linux", home: directory, env: {} };
  const layer = Layer.mergeAll(
    BunServices.layer,
    AgentState.layer(join(directory, "state.db")),
    providersLayer(sourceProviders, normalizers),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, AgentState.Service | Providers | BunServices.BunServices>,
  ) => Effect.runPromise(effect.pipe(Effect.provide(layer)));
  return {
    claude: join(directory, `.claude/projects/p/${session}.jsonl`),
    codex: join(
      directory,
      `.codex/sessions/2026/01/02/rollout-2026-01-02T03-04-05-${session}.jsonl.zst`,
    ),
    images: join(directory, "images"),
    /** Collects what is new and returns it as the server receives it. */
    sync: () =>
      run(
        Effect.gen(function* () {
          yield* collect({ host, providers: ["claude", "codex"] });
          const state = yield* AgentState.Service;
          const batchId = crypto.randomUUID();
          const { records } = yield* state.claimBatch({
            batchId,
            machineId: MachineId.make(crypto.randomUUID()),
            agentVersion: "test",
          });
          yield* state.markDelivered(batchId);
          return records;
        }),
      ),
    stripped: (choices: { readonly images: boolean; readonly output: boolean }, apply = true) =>
      run(
        strip({
          host,
          idleDays: 14,
          choices,
          apply,
          imagesDirectory: join(directory, "images"),
          onProgress: () => Effect.void,
        }),
      ),
  };
};
const both = { images: true, output: true };

test("strips only what was chosen, keeps the rest, and changes nothing the second time", () =>
  withDirectory(async (directory) => {
    const { claude, images, stripped, sync } = machine(directory);
    await writeOld(claude, claudeSession);
    await sync();

    const preview = await stripped(both, false);
    expect([preview.images.items, preview.output.items]).toEqual([2, 2]);
    expect(await Bun.file(claude).text()).toBe(claudeSession);

    await stripped({ images: true, output: false });
    const moved = await Bun.file(claude).text();
    expect(moved).not.toContain(picture(2));
    expect(moved).toContain("run-start");
    const key = /turnstash image ([0-9a-f]{16})/.exec(moved)?.[1];
    expect(await readdir(images)).toEqual([`${key}.bin`]);
    expect((await Bun.file(join(images, `${key}.bin`)).bytes()).toBase64()).toBe(picture(2));

    await stripped({ images: false, output: true });
    const text = await Bun.file(claude).text();
    for (const kept of ["ask-start", picture(1), "run-end", "fail-start", "answer-start"])
      expect(text).toContain(kept);
    expect(text).not.toContain("run-start");
    expect(text.endsWith(damaged)).toBe(true);
    expect((await stat(claude)).mtimeMs).toBe(old.getTime());

    expect((await stripped(both)).files).toMatchObject({ stripped: 0, unchanged: 1 });
    expect(await Bun.file(claude).text()).toBe(text);
    expect(await readdir(dirname(claude))).toEqual([`${session}.jsonl`]);
  }));

test("a stripped session is not sent again, even when the agent lost its state", () =>
  withDirectory(async (directory) => {
    const { claude, stripped, sync } = machine(directory);
    await writeOld(claude, claudeSession);
    const full = new Map((await sync()).map((record) => [record.recordKey, record.contentHash]));
    await stripped(both);
    expect(await sync()).toEqual([]);

    const later = `${JSON.stringify(said("later", "one more"))}\n`;
    await writeFile(claude, (await Bun.file(claude).text()) + later);
    expect((await sync()).map(({ recordKey }) => String(recordKey))).toEqual([
      String(Buffer.byteLength(claudeSession)),
    ]);

    await Bun.file(join(directory, "state.db")).delete();
    const resent = await sync();
    expect(resent.length).toBeGreaterThan(1);
    for (const { recordKey, contentHash, payload } of resent)
      if (!payload.includes("one more")) expect(full.get(recordKey)).toBe(contentHash);
  }));

test("keeps the length of a Codex session, whose turns Codex finds by byte offset", () =>
  withDirectory(async (directory) => {
    const { codex, stripped, sync } = machine(directory);
    await writeOld(codex, Bun.zstdCompressSync(codexSession));
    await sync();
    await stripped(both);
    const text = Buffer.from(Bun.zstdDecompressSync(await Bun.file(codex).bytes())).toString();
    expect(text).not.toContain("run-start");
    expect(text).toContain("run-end");
    expect(text.split("\n").map((line) => line.length)).toEqual(
      codexSession.split("\n").map((line) => line.length),
    );
  }));

test("leaves files alone that the server lacks or that cannot be read", () =>
  withDirectory(async (directory) => {
    const { claude, codex, stripped, sync } = machine(directory);
    await writeOld(codex, Bun.zstdCompressSync(codexSession));
    await sync();
    const broken = Buffer.from("not a compressed session");
    await writeOld(codex, broken);
    await writeOld(claude, claudeSession);
    const { errors, files } = await stripped(both);
    expect(errors.map(({ path }) => path)).toEqual([codex]);
    expect(files).toMatchObject({ stripped: 0, unsynced: 1 });
    expect(Buffer.from(await Bun.file(codex).bytes())).toEqual(Buffer.from(broken));
    expect(await Bun.file(claude).text()).toBe(claudeSession);
  }));

test("keeps a line from a program that opened the session before the swap", () =>
  withDirectory(async (directory) => {
    const path = join(directory, "session.jsonl");
    await writeFile(path, "full\n");
    await writeFile(`${path}.strip`, "short\n");
    const other = openSync(path, "a");
    // Windows refuses to replace a file that is open, and then the old one stays.
    const swap = swapFile(`${path}.strip`, path, await stat(path)).catch(() => false);
    await setTimeout(5);
    writeSync(other, "late\n");
    closeSync(other);
    const text = (await swap) ? "short\nlate\n" : "full\nlate\n";
    expect(await Bun.file(path).text()).toBe(text);
  }));
