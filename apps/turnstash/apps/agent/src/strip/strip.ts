import { isUtf8 } from "node:buffer";
import { createHash, type Hash } from "node:crypto";
import { createReadStream, createWriteStream, type Stats, statSync } from "node:fs";
import { open, realpath, rename, rm, utimes } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, sep } from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, createZstdDecompress } from "node:zlib";

import {
  batchLimits,
  filePathOf,
  type HostEnv,
  type JsonlSource,
  streamIdOf,
} from "@aqt/turnstash-core";
import { Clock, DateTime, Effect, Result, Schema } from "effect";

import { originalLength } from "../extract/jsonl.ts";
import { Providers } from "../providers.ts";
import { AgentState } from "../state.ts";
import { keepImage } from "./images.ts";
import { emptyTallies, stripper, tallyTypes } from "./rules.ts";

export const strippable = ["claude", "codex"] as const;
export type Strippable = (typeof strippable)[number];

export class RealSessions extends Schema.TaggedError<RealSessions>()("RealSessions", {
  message: Schema.String,
}) {}

class StripFailed extends Schema.TaggedError<StripFailed>()("StripFailed", {
  cause: Schema.Defect(),
}) {}

const newline = 0x0a;

/** Every line with its newline. The last one has none when the file ends without it. */
export async function* linesOf(path: string, compressed: boolean, hash: Hash) {
  const file = createReadStream(path, { highWaterMark: 1024 * 1024 });
  const input = compressed ? file.pipe(createZstdDecompress()) : file;
  if (compressed) file.on("error", (error) => input.destroy(error));
  let rest: Array<Buffer> = [];
  // SAFETY: neither stream has an encoding or runs in object mode, so both yield buffers.
  for await (const chunk of input as AsyncIterable<Buffer>) {
    hash.update(chunk);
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

type Rules = ReturnType<typeof stripper>;

// Codex keeps the byte offset of every turn in a database, and refuses to fork a session whose file is shorter
// than that. So a stripped record is padded with spaces to its old length, which compression reduces to nothing.
// A line that is not whole, valid text is passed on byte for byte, and so is one that cannot be sent on.
export const strippedLine = (line: Buffer, rules: Rules, padded: boolean) => {
  const unchanged = { line, length: line.length };
  if (line.at(-1) !== newline || !isUtf8(line)) return unchanged;
  const text = line.toString("utf8");
  // The rules see a record stripped earlier too, since it can say what kind of call a later output belongs to.
  const record = rules.line(text);
  if (record === undefined || originalLength(text) !== undefined) return unchanged;
  const kept = JSON.stringify(record).slice(1, -1);
  const next = Buffer.from(`{${kept === "" ? "" : `${kept},`}"strippedBytes":${line.length}}\n`);
  if (next.length >= line.length || next.length >= batchLimits.maxBytes) return unchanged;
  if (!padded) return { line: next, length: next.length };
  const same = Buffer.alloc(line.length, " ");
  next.copy(same, 0, 0, next.length - 1);
  same[line.length - 1] = newline;
  return { line: same, length: next.length };
};

const sameFile = (a: Stats, b: Stats) => a.size === b.size && a.mtimeMs === b.mtimeMs;

export type Outcome =
  | "stripped"
  | "nothing to strip"
  | "not compressed by Codex yet"
  | "not on the server yet"
  | "touched meanwhile";

export interface StripOptions {
  readonly host: HostEnv;
  readonly providers: ReadonlyArray<Strippable>;
  readonly idleDays: number;
  readonly apply: boolean;
  readonly unsynced: boolean;
  readonly dropCopies: boolean;
  readonly realFolders: boolean;
  readonly imagesDirectory: string;
  readonly onProgress?: (done: number, total: number) => Effect.Effect<void>;
}

const sessionOf = (relativePath: string) =>
  /^(.*?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/.exec(relativePath)?.[1] ?? relativePath;

/** Files of sessions in which nothing, subagents included, was written for the given time. */
const idleFiles = Effect.fn("Strip.idleFiles")(function* (
  provider: Strippable,
  { host, idleDays }: Pick<StripOptions, "host" | "idleDays">,
) {
  const { sources } = yield* Providers;
  const source = sources.find((candidate) => candidate.id === provider);
  const now = yield* Clock.currentTimeMillis;
  const files = [];
  for (const root of source?.roots(host) ?? [])
    for (const descriptor of yield* source?.discover(root) ?? Effect.succeed([])) {
      if (descriptor.kind !== "jsonl") continue;
      const path = join(root.path, filePathOf(descriptor));
      const info = statSync(path, { throwIfNoEntry: false });
      if (info) files.push({ provider, descriptor, path, info });
    }
  const sessions = Map.groupBy(files, ({ descriptor }) => sessionOf(descriptor.relativePath));
  return [...sessions.values()]
    .filter((group) => group.every(({ info }) => now - info.mtimeMs >= idleDays * 86_400_000))
    .flat();
});

const guardRealSessions = Effect.fn("Strip.guardRealSessions")(function* (
  host: HostEnv,
  paths: ReadonlyArray<string>,
) {
  const { sources } = yield* Providers;
  // Bun reads the home folder from the environment on Windows, so only a folder named by CLAUDE_CONFIG_DIR or
  // CODEX_HOME counts as a copy.
  const roots = [host.home, userInfo().homedir].flatMap((home) =>
    sources.flatMap((source) => source.roots({ os: host.os, home, env: {} })),
  );
  const resolved = (path: string) =>
    Effect.promise(() => realpath(path).catch(() => path)).pipe(
      Effect.map((real) => (host.os === "linux" ? real : real.toLowerCase())),
    );
  const real = yield* Effect.forEach(roots, ({ path }) => resolved(path));
  for (const path of paths) {
    const target = yield* resolved(path);
    if (real.some((root) => target.startsWith(root.endsWith(sep) ? root : root + sep)))
      return yield* new RealSessions({
        message: `${path} is a real session. This prototype writes there only with --real-folders.`,
      });
  }
});

const attempt = <A>(body: () => Promise<A>) =>
  Effect.tryPromise({ try: body, catch: (cause) => new StripFailed({ cause }) });

const stripFile = Effect.fn("Strip.file")(function* (
  provider: Strippable,
  descriptor: JsonlSource,
  path: string,
  info: Stats,
  options: StripOptions,
) {
  const date = DateTime.formatIsoDateUtc(yield* DateTime.now);
  const compressed = descriptor.compression === "zstd";
  const rules = stripper(provider, date, options);
  const hash = createHash("sha256");
  const size = { before: 0, after: 0 };
  let imageBytes = 0;
  let saving: Array<Promise<number>> = [];
  const saveImages = async () => {
    for (const added of await Promise.all(saving)) imageBytes += added;
    saving = [];
  };
  async function* output() {
    for await (const line of linesOf(path, compressed, hash)) {
      const next = strippedLine(line, rules, compressed);
      size.before += line.length;
      size.after += next.length;
      for (const { key, bytes } of rules.takeImages())
        if (options.apply) saving.push(keepImage(options.imagesDirectory, key, bytes));
      if (saving.length >= 8) await saveImages();
      yield next.line;
    }
    await saveImages();
  }
  const finished = (outcome: Outcome, bytesAfter = info.size) => ({
    outcome,
    bytesAfter,
    rawBefore: size.before,
    rawAfter: size.after,
    tallies: rules.tallies,
    images: rules.images,
    imageBytes,
  });

  if (provider === "codex" && !compressed) return finished("not compressed by Codex yet");
  if (!options.apply) {
    let bytesAfter = 0;
    yield* attempt(() =>
      pipeline(
        output,
        compressed ? createZstdCompress() : new PassThrough(),
        async (written: AsyncIterable<Buffer>) => {
          for await (const chunk of written) bytesAfter += chunk.length;
        },
      ),
    );
    return finished(size.after < size.before ? "stripped" : "nothing to strip", bytesAfter);
  }

  const state = yield* AgentState.Service;
  const streamId = streamIdOf(descriptor);
  const checkpoint = yield* state.streamCheckpoint(provider, streamId);
  if (
    !options.unsynced &&
    (checkpoint.byteOffset === 0 || (yield* state.unsentCount(provider, streamId)) > 0)
  )
    return finished("not on the server yet");

  const pending = `${path}.${crypto.randomUUID()}.strip`;
  return yield* Effect.gen(function* () {
    yield* attempt(() => {
      const file = createWriteStream(pending, { flags: "wx", mode: 0o600 });
      return compressed ? pipeline(output, createZstdCompress(), file) : pipeline(output, file);
    });
    if (size.after >= size.before) return finished("nothing to strip");
    if (
      !options.unsynced &&
      (checkpoint.byteOffset !== size.before || checkpoint.prefixHash !== hash.digest("hex"))
    )
      return finished("not on the server yet");
    const bytesAfter = yield* attempt(async () => {
      const file = await open(pending, "r+");
      await file.sync();
      const written = await file.stat();
      await file.close();
      await utimes(pending, info.atime, info.mtime);
      return written.size;
    });
    if (!sameFile(info, statSync(path))) return finished("touched meanwhile");
    yield* attempt(() => rename(pending, path));
    return finished("stripped", bytesAfter);
  }).pipe(Effect.ensuring(Effect.promise(() => rm(pending, { force: true }))));
});

export interface StripSummary {
  files: number;
  bytesBefore: number;
  bytesAfter: number;
  rawBefore: number;
  rawAfter: number;
  readonly tallies: Rules["tallies"];
  readonly outcomes: Map<Outcome, number>;
  readonly images: Map<string, number>;
  imageBytes: number;
  readonly errors: Array<{ readonly path: string; readonly error: string }>;
}

export const strip = Effect.fn("Strip.run")(function* (options: StripOptions) {
  const files = (yield* Effect.forEach(options.providers, (provider) =>
    idleFiles(provider, options),
  )).flat();
  if (options.apply && !options.realFolders)
    yield* guardRealSessions(
      options.host,
      files.map(({ path }) => path),
    );
  const summary: StripSummary = {
    files: files.length,
    bytesBefore: 0,
    bytesAfter: 0,
    rawBefore: 0,
    rawAfter: 0,
    tallies: emptyTallies(),
    outcomes: new Map(),
    images: new Map(),
    imageBytes: 0,
    errors: [],
  };
  for (const [index, { provider, descriptor, path, info }] of files.entries()) {
    yield* options.onProgress?.(index, files.length) ?? Effect.void;
    const result = yield* stripFile(provider, descriptor, path, info, options).pipe(Effect.result);
    if (Result.isFailure(result)) {
      const { cause, message } = result.failure;
      summary.errors.push({ path, error: cause instanceof Error ? cause.message : message });
      continue;
    }
    const file = result.success;
    summary.outcomes.set(file.outcome, (summary.outcomes.get(file.outcome) ?? 0) + 1);
    if (file.outcome !== "stripped" && file.outcome !== "nothing to strip") continue;
    summary.bytesBefore += info.size;
    summary.bytesAfter += file.outcome === "stripped" ? file.bytesAfter : info.size;
    summary.rawBefore += file.rawBefore;
    summary.rawAfter += file.rawAfter;
    summary.imageBytes += file.imageBytes;
    for (const type of tallyTypes) {
      summary.tallies[type].items += file.tallies[type].items;
      summary.tallies[type].before += file.tallies[type].before;
      summary.tallies[type].after += file.tallies[type].after;
    }
    for (const [key, image] of file.images) summary.images.set(key, image);
  }
  return summary;
});
