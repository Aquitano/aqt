#!/usr/bin/env bun
import { constants, lstatSync, realpathSync } from "node:fs";
import { type FileHandle, link, open, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";

import { Schema } from "effect";

const hex = /^[a-f0-9]{64}$/;
const summary = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ snapshot_id: Schema.String.check(Schema.isPattern(hex)) })),
);
const snapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ paths: Schema.Tuple([Schema.String]), tags: Schema.Array(Schema.String) }),
  ),
);
const restic = ["restic", "--no-cache", "--quiet"];

class Problem extends Error {}

function metadata(args: string[], stdin: number | "ignore" = "ignore") {
  const result = Bun.spawnSync([...restic, "--json", ...args], { stdin, stderr: "ignore" });
  if (result.exitCode !== 0) {
    throw new Problem("Restic failed. Check the repository, password and snapshot ID.");
  }
  return result.stdout.toString();
}

async function sha256(bytes: AsyncIterable<Uint8Array>) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of bytes) hash.update(chunk);
  return hash.digest("hex");
}

// Positional reads leave the descriptor at byte zero for Restic's stdin.
function fileHash(file: FileHandle) {
  return sha256(file.createReadStream({ start: 0, autoClose: false }));
}

async function verify(id: string, name: string, expected: string, target?: FileHandle) {
  const dump = Bun.spawn([...restic, "dump", id, name], {
    stdin: "ignore",
    stdout: target?.fd ?? "pipe",
    stderr: "ignore",
  });
  const streamed = dump.stdout instanceof ReadableStream ? await sha256(dump.stdout) : undefined;
  if ((await dump.exited) !== 0) throw new Problem("Restic could not read the snapshot.");
  const actual = target ? await fileHash(target) : streamed;
  if (actual !== expected) throw new Problem("The recovered bytes did not match the source hash.");
}

async function backup(path: string) {
  if (!lstatSync(path).isFile()) throw new Problem("Choose the original session file.");
  await using file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const before = await file.stat({ bigint: true });
  if (!before.isFile() || !before.size) throw new Problem("Choose a nonempty session file.");
  const hash = await fileHash(file);
  const name = basename(path);
  const { snapshot_id: id } = summary(
    metadata(
      [
        "backup",
        "--stdin",
        "--stdin-filename",
        name,
        "--tag",
        "turnstash",
        "--tag",
        `sha256:${hash}`,
      ],
      file.fd,
    ),
  );
  await verify(id, `/${name}`, hash);
  const after = lstatSync(path, { bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs ||
    before.size !== after.size
  ) {
    throw new Problem("The session changed during backup. Close it and retry.");
  }
  console.log(id);
}

async function restore(id: string, path: string) {
  if (!hex.test(id)) throw new Problem("Supply a full Restic snapshot ID.");
  if (lstatSync(path, { throwIfNoEntry: false }))
    throw new Problem("Choose an unused output path.");
  const {
    paths: [name],
    tags,
  } = snapshot(metadata(["cat", "snapshot", id]));
  const hash = tags.find((tag) => tag.startsWith("sha256:"))?.slice(7);
  if (!tags.includes("turnstash") || !hash || !hex.test(hash) || !/^\/[^/]+\.jsonl$/.test(name)) {
    throw new Problem("Choose a Turnstash session snapshot.");
  }
  const temporary = join(dirname(path), `.turnstash-${crypto.randomUUID()}`);
  await using file = await open(temporary, "wx+", 0o600);
  try {
    await verify(id, name, hash, file);
    await file.sync();
    // A hard link publishes the verified bytes only if the destination is still free.
    await link(temporary, path);
  } finally {
    await unlink(temporary);
  }
}

function sessionPath(input: string) {
  const path = resolve(input);
  if (
    extname(input) !== ".jsonl" ||
    input.split(/[\\/]/).includes("..") ||
    realpathSync(dirname(path)) !== dirname(path)
  ) {
    throw new Problem("Use a .jsonl path without symlinks or '..' segments.");
  }
  return path;
}

const usage = "Usage: restic.ts backup CLOSED.jsonl | restic.ts restore SNAPSHOT_ID NEW.jsonl";
const args = process.argv.slice(2);
const [action, input, output] = args;
try {
  if (action === "--help") console.log(usage);
  else if (action === "backup" && input && args.length === 2) await backup(sessionPath(input));
  else if (action === "restore" && input && output && args.length === 3)
    await restore(input, sessionPath(output));
  else throw new Problem(usage);
} catch (error) {
  console.error(
    error instanceof Problem ? error.message : "Check Restic, file permissions and paths.",
  );
  process.exitCode = 1;
}
