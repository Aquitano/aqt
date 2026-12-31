import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, type BigIntStats, lstatSync } from "node:fs";
import {
  appendFile,
  link,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import { createZstdCompress, createZstdDecompress } from "node:zlib";

import {
  batchLimits,
  filePathOf,
  type HostEnv,
  type JsonlSource,
  originalLength,
  streamIdOf,
} from "@aqt/turnstash-core";
import { Clock, DateTime, Effect, Option, Result, Schema } from "effect";

import { Providers } from "../providers.ts";
import { AgentState } from "../state.ts";
import { keepImage } from "./images.ts";
import {
  addTally,
  type CutExample,
  emptyTally,
  largestCuts,
  type StripChoices,
  stripper,
  type Tally,
} from "./rules.ts";

const strippable = ["claude", "codex"] as const;
type Strippable = (typeof strippable)[number];

class StripFailed extends Schema.TaggedError<StripFailed>()("StripFailed", {
  cause: Schema.Defect(),
}) {}

const attempt = <A>(body: () => Promise<A>) =>
  Effect.tryPromise({ try: body, catch: (cause) => new StripFailed({ cause }) });

const newline = 0x0a;

/** Every line with its newline. The last one has none when the file ends without it. */
async function* linesOf(path: string, compressed: boolean) {
  const file = createReadStream(path, { highWaterMark: 1024 * 1024 });
  const input = compressed ? file.pipe(createZstdDecompress()) : file;
  if (compressed) file.on("error", (error) => input.destroy(error));
  let rest: Array<Buffer> = [];
  // SAFETY: neither stream has an encoding or runs in object mode, so both yield buffers.
  for await (const chunk of input as AsyncIterable<Buffer>) {
    let start = 0;
    for (let end = chunk.indexOf(newline); end >= 0; end = chunk.indexOf(newline, start)) {
      const line = chunk.subarray(start, end + 1);
      yield rest.length === 0 ? line : Buffer.concat([...rest, line]);
      rest = [];
      start = end + 1;
    }
    if (start < chunk.length) rest.push(chunk.subarray(start));
  }
  if (rest.length > 0) yield Buffer.concat(rest);
}

// A damaged line passes byte for byte, and so does one that would still be too long to read back.
// Codex keeps the byte offset of every turn in a database, and refuses to fork a session whose file got shorter.
// So a Codex record is padded with spaces to its old length, which the compression of its file reduces to nothing.
const strippedLine = (
  line: Buffer,
  rules: Pick<ReturnType<typeof stripper>, "line">,
  padded: boolean,
): Buffer => {
  if (line.at(-1) !== newline || !isUtf8(line)) return line;
  const text = line.toString("utf8");
  const record = rules.line(text);
  if (record === undefined) return line;
  const json = JSON.stringify(record);
  const next = Buffer.from(
    originalLength(text) === undefined
      ? `${json.slice(0, -1)},"strippedBytes":${line.length}}\n`
      : `${json}\n`,
  );
  if (next.length >= line.length || next.length >= batchLimits.maxBytes) return line;
  if (!padded) return next;
  const same = Buffer.alloc(line.length, " ");
  next.copy(same, 0, 0, next.length - 1);
  same[line.length - 1] = newline;
  return same;
};

const sameFile = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;

/**
 * Puts the file `next` in the place of `path`, unless `path` changed since `info`. A program that opened the old
 * file just before the swap still writes to it, so a second name keeps it for a moment and what arrives moves over.
 */
export const swapFile = async (next: string, path: string, info: BigIntStats) => {
  const old = `${next}.old`;
  await link(path, old);
  try {
    if (!sameFile(info, await stat(old, { bigint: true }))) return false;
    await rename(next, path);
    await setTimeout(20);
    const read = Number(info.size);
    if ((await stat(old)).size > read) await appendFile(path, (await readFile(old)).subarray(read));
    return true;
  } finally {
    await rm(old, { force: true });
  }
};

const dayMillis = 86_400_000;

/** Removes what a strip that was killed left behind. Another strip may still be writing a newer one. */
const removeLeftovers = async (directory: string, now: number) => {
  const names = await readdir(directory);
  const leftovers = names.filter((name) => /\.strip(?:\.old)?$/.test(name));
  await Promise.all(
    leftovers.map(async (name) => {
      const path = join(directory, name);
      if (now - (await stat(path)).ctimeMs > dayMillis) await rm(path, { force: true });
    }),
  );
};

interface SessionFile {
  readonly provider: Strippable;
  readonly descriptor: JsonlSource;
  readonly path: string;
  readonly info: BigIntStats;
}

const sessionOf = (relativePath: string) =>
  /^(.*?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/.exec(relativePath)?.[1] ?? relativePath;

/**
 * Files of sessions to which nothing, subagents included, was added for the given time. Codex compresses a
 * session once it is finished, and only then it can be stripped.
 */
const idleFiles = Effect.fn("Strip.idleFiles")(function* (host: HostEnv, idleDays: number) {
  const { sources } = yield* Providers;
  const now = yield* Clock.currentTimeMillis;
  const files: Array<SessionFile> = [];
  for (const provider of strippable) {
    const source = sources.find((candidate) => candidate.id === provider);
    for (const root of source?.roots(host) ?? [])
      for (const descriptor of yield* source?.discover(root) ?? Effect.succeed([])) {
        if (descriptor.kind !== "jsonl") continue;
        if (provider === "codex" && descriptor.compression !== "zstd") continue;
        const path = join(root.path, filePathOf(descriptor));
        const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        // The swap would put a file in the place of a link, and leave the session it points to as it is.
        if (info?.isFile()) files.push({ provider, descriptor, path, info });
      }
  }
  const sessions = Map.groupBy(files, ({ descriptor }) => sessionOf(descriptor.relativePath));
  return [...sessions.values()]
    .filter((group) =>
      group.every(({ info }) => now - Number(info.mtimeMs) >= idleDays * dayMillis),
    )
    .flat();
});

type Outcome = "stripped" | "unchanged" | "unsynced" | "deleted" | "touched";

/** Reads one file, and rewrites it when `apply` is set. */
const stripFile = Effect.fn("Strip.file")(function* (
  { provider, descriptor, path, info }: SessionFile,
  { choices, apply, imagesDirectory }: StripOptions,
) {
  const observedAt = yield* DateTime.now;
  const compressed = descriptor.compression === "zstd";
  const days = {
    today: DateTime.formatIsoDateUtc(observedAt),
    lastUsed: info.mtime.toISOString().slice(0, 10),
  };
  const rules = stripper(provider, days, choices);
  const size = { read: 0, written: 0 };
  let changed = false;
  let deleted = false;
  let bytesAfter = Number(info.size);
  const finished = (outcome: Outcome) => ({ outcome, rules, size: size.read, bytesAfter });

  if (info.size === 0n) return finished("unchanged");
  // Only the server keeps the full text, so a session it lacks in part stays whole.
  const state = yield* AgentState.Service;
  const streamId = streamIdOf(descriptor);
  const sent = yield* state.streamCheckpoint(provider, streamId);
  if (sent.byteOffset === 0 || (yield* state.unsentCount(provider, streamId)) > 0)
    return finished("unsynced");
  // An agent sends nothing of a session that was deleted on the server, and still counts it as read to its end.
  const tombstoned = yield* state.tombstonedKeys(provider);
  const { conversationKeyOf } = (yield* Providers).normalizers[provider];
  const isDeleted = (line: Buffer) =>
    tombstoned.size > 0 &&
    Option.exists(conversationKeyOf(streamId, line.toString("utf8")), (key) => tombstoned.has(key));

  // The whole file is checked before anything is written, so a session left alone leaves no images behind.
  const read = createHash("sha256");
  yield* attempt(async () => {
    for await (const line of linesOf(path, compressed)) {
      deleted ||= isDeleted(line);
      size.read += line.length;
      read.update(line);
      if (apply) continue;
      changed = rules.line(line.toString("utf8")) !== undefined || changed;
      rules.takeImages();
    }
  });
  if (deleted) return finished("deleted");
  if (sent.byteOffset !== size.read || sent.prefixHash !== read.digest("hex"))
    return finished("unsynced");
  if (!apply) return finished(changed ? "stripped" : "unchanged");

  const reread = createHash("sha256");
  const written = createHash("sha256");
  async function* lines() {
    let saving: Array<Promise<void>> = [];
    for await (const line of linesOf(path, compressed)) {
      const next = strippedLine(line, rules, compressed);
      changed ||= next !== line;
      reread.update(line);
      size.written += next.length;
      written.update(next);
      for (const { key, bytes } of rules.takeImages()) {
        const saved = keepImage(imagesDirectory, key, bytes);
        // It may fail while the next lines are read. The file then fails below, and not the program here.
        saved.catch(() => undefined);
        saving.push(saved);
      }
      if (saving.length >= 8) {
        await Promise.all(saving);
        saving = [];
      }
      yield next;
    }
    await Promise.all(saving);
  }

  const pending = `${path}.${crypto.randomUUID()}.strip`;
  return yield* Effect.gen(function* () {
    yield* attempt(() => {
      const file = createWriteStream(pending, { flags: "wx", mode: 0o600 });
      return compressed ? pipeline(lines, createZstdCompress(), file) : pipeline(lines, file);
    });
    // What is cut has to be what the server got, not what someone wrote since the check.
    if (reread.digest("hex") !== sent.prefixHash) return finished("touched");
    if (!changed) return finished("unchanged");
    const onDisk = yield* attempt(async () => {
      const file = await open(pending, "r+");
      await file.sync();
      await file.close();
      await utimes(pending, info.atime, info.mtime);
      return (await stat(pending)).size;
    });
    // An agent too old to know stripped records then finds the file read to its end, and sends none of them.
    // If the swap fails, the full file no longer matches and is read again, which sends nothing either.
    yield* state.commitScan(
      provider,
      streamId,
      {
        byteOffset: size.written,
        prefixHash: written.digest("hex"),
        strippedBytes: (sent.strippedBytes ?? 0) + size.read - size.written,
      },
      [],
      DateTime.formatIso(observedAt),
    );
    if (!(yield* attempt(() => swapFile(pending, path, info)))) return finished("touched");
    bytesAfter = onDisk;
    return finished("stripped");
  }).pipe(Effect.ensuring(Effect.promise(() => rm(pending, { force: true }))));
});

export interface StripOptions {
  readonly host: HostEnv;
  readonly idleDays: number;
  readonly choices: StripChoices;
  readonly apply: boolean;
  readonly imagesDirectory: string;
  readonly onProgress: (done: number, total: number) => Effect.Effect<void>;
}

export interface StripSummary {
  readonly idle: number;
  readonly files: Record<Outcome, number>;
  readonly images: Tally;
  readonly output: Tally;
  /** The size of every image taken out, by key. */
  readonly keys: ReadonlyMap<string, number>;
  readonly examples: ReadonlyArray<CutExample>;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  /** What each kind takes on the disk, estimated for compressed files. */
  readonly onDisk: { readonly images: number; readonly output: number };
  readonly errors: ReadonlyArray<{ readonly path: string; readonly error: string }>;
}

// Base64 compresses to the size of its bytes, and other text to what is left of the file.
const base64Ratio = 0.75;

export const strip = Effect.fn("Strip.run")(function* (options: StripOptions) {
  const sessions = yield* idleFiles(options.host, options.idleDays);
  const files = { stripped: 0, unchanged: 0, unsynced: 0, deleted: 0, touched: 0 };
  const images = emptyTally();
  const output = emptyTally();
  const keys = new Map<string, number>();
  const examples: Array<CutExample> = [];
  const bytes = { before: 0, after: 0 };
  const onDisk = { images: 0, output: 0 };
  const errors: Array<{ path: string; error: string }> = [];
  if (options.apply) {
    const now = yield* Clock.currentTimeMillis;
    for (const directory of new Set(sessions.map(({ path }) => dirname(path))))
      yield* Effect.ignore(attempt(() => removeLeftovers(directory, now)));
  }
  let done = 0;
  const one = Effect.fn("Strip.one")(function* (session: SessionFile) {
    const result = yield* Effect.result(stripFile(session, options));
    yield* options.onProgress((done += 1), sessions.length);
    if (Result.isFailure(result)) {
      const { cause, message } = result.failure;
      errors.push({ path: session.path, error: cause instanceof Error ? cause.message : message });
      return;
    }
    const { outcome, rules, size, bytesAfter } = result.success;
    files[outcome] += 1;
    const before = Number(session.info.size);
    bytes.before += before;
    bytes.after += bytesAfter;
    if (outcome !== "stripped") return;
    addTally(images, rules.images);
    addTally(output, rules.output);
    for (const [key, imageBytes] of rules.keys) keys.set(key, imageBytes);
    examples.push(...largestCuts(rules.examples));
    const compressed = session.descriptor.compression === "zstd";
    const ratio = compressed
      ? (before - rules.images.before * base64Ratio) / (size - rules.images.before)
      : 1;
    // Copies of one image compress to less than that, but never does a file lose more than it has.
    const imagesOnDisk = Math.min(
      before,
      (rules.images.before - rules.images.after) * (compressed ? base64Ratio : 1),
    );
    onDisk.images += imagesOnDisk;
    onDisk.output += Math.min(
      before - imagesOnDisk,
      (rules.output.before - rules.output.after) * Math.max(0, ratio),
    );
  });
  // Most of the time goes to reading, not to the rules.
  yield* Effect.forEach(sessions, one, { concurrency: 4, discard: true });
  return {
    idle: sessions.length,
    files,
    images,
    output,
    keys,
    examples: largestCuts(examples),
    bytesBefore: bytes.before,
    bytesAfter: bytes.after,
    onDisk,
    errors,
  } satisfies StripSummary;
});
