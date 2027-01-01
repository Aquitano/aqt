import { join } from "node:path";

import {
  filePathOf,
  type HostEnv,
  type KeepImage,
  type MachineId,
  maxImageRecords,
  type RawRecord,
  type RecordKey,
  type SourceDescriptor,
  type StreamId,
  streamIdOf,
} from "@aqt/turnstash-core";
import { Effect, type FileSystem, Option, type Path, Predicate, Stream } from "effect";
import { HttpClientError } from "effect/http";

import { extractWholeFile, openJsonlRecords } from "./extract/jsonl.ts";
import { readSqliteRow } from "./extract/sqlite.ts";
import { prepareForSync, redactSource } from "./payload.ts";
import { Providers } from "./providers.ts";
import type { ApiClient } from "./push.ts";
import { AgentState, type PendingRecord } from "./state.ts";

export interface ImageSyncSummary {
  readonly sent: number;
  readonly bytes: number;
  /** Images the server still lacks, and those among them that this machine can no longer provide. */
  readonly waiting: number;
  readonly lost: number;
  readonly error: string | null;
}

interface Source {
  readonly descriptor: SourceDescriptor;
  readonly path: string;
}

const statusOf = <E>(error: E) =>
  HttpClientError.isHttpClientError(error) ? error.response?.status : undefined;

type PushFailure = Effect.Error<ReturnType<ApiClient["ingest"]["pushImage"]>>;
const maxFailures = 3;

// The server or a proxy will not take this image, whatever happens to the others.
const isRefused = (error: PushFailure) => {
  const status = statusOf(error);
  return (
    Predicate.isTagged(error, "BadRequest") || status === 400 || status === 413 || status === 422
  );
};

const sourcesOf = Effect.fn("Images.sources")(function* (host: HostEnv) {
  const { sources } = yield* Providers;
  const found = new Map<string, Source>();
  for (const source of sources)
    for (const root of source.roots(host))
      for (const descriptor of yield* source
        .discover(root)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<SourceDescriptor> => [])))
        found.set(`${source.id} ${streamIdOf(descriptor)}`, {
          descriptor,
          path: join(root.path, filePathOf(descriptor)),
        });
  return found;
});

type ReadRecord = (
  recordKey: RecordKey,
  keep: KeepImage,
) => Effect.Effect<RawRecord, unknown, FileSystem.FileSystem | Path.Path>;

// A line longer than a batch loses its images while it is read, so they are taken there already.
const openRecords = Effect.fn("Images.openRecords")(function* (
  streamId: StreamId,
  { descriptor, path }: Source,
) {
  let read: ReadRecord;
  switch (descriptor.kind) {
    case "jsonl":
      read = yield* openJsonlRecords(streamId, path, descriptor.compression);
      break;
    case "json":
      read = (recordKey, keep) =>
        descriptor.readRecords === undefined
          ? extractWholeFile(streamId, path, {}, keep)
          : descriptor
              .readRecords(streamId, path)
              .pipe(
                Effect.flatMap((records) =>
                  Effect.fromNullishOr(records.find((record) => record.recordKey === recordKey)),
                ),
              );
      break;
    case "sqlite":
      read = (recordKey) => readSqliteRow(streamId, path, descriptor, recordKey);
      break;
  }
  return read;
});

/**
 * Sends the images of records the server already has. It asks which ones are missing, reads those from the session
 * again and uploads them. A record stays in the queue until all its images have arrived, so the next sync goes on
 * where this one stopped.
 */
const sendImages = Effect.fn("Images.send")(function* (
  client: ApiClient,
  machineId: MachineId,
  host: HostEnv,
  onProgress: (sent: { readonly done: number; readonly total: number }) => Effect.Effect<void>,
  summary: { sent: number; bytes: number },
) {
  const state = yield* AgentState.Service;
  const { normalizers } = yield* Providers;
  const total = (yield* state.imageCounts()).waiting;
  const handled = new Set<string>();
  const handle = (sha256: string) => {
    handled.add(sha256);
    return onProgress({ done: Math.min(handled.size, total), total });
  };
  const failures: Array<PushFailure> = [];
  const tried = new Set<string>();
  const later = new Set<string>();
  let sources: Map<string, Source> | undefined;
  let after = 0;

  while (true) {
    const page = yield* state.pendingImages(after, maxImageRecords);
    const last = page.at(-1);
    if (last === undefined) break;
    after = last.id;
    const { missing, unknown } = yield* client.ingest.linkImages({
      payload: { machineId, records: page },
    });
    const wanted = new Set(missing);
    const untaken = new Set(unknown);
    for (const { images } of page)
      for (const { sha256 } of images)
        if (!wanted.has(sha256) && !untaken.has(sha256)) yield* handle(sha256);
    const open = page.filter(({ images }) => images.some(({ sha256 }) => wanted.has(sha256)));
    if (open.length > 0) sources ??= yield* sourcesOf(host);

    const sendStream = Effect.fn("Images.sendStream")(function* (
      records: ReadonlyArray<PendingRecord>,
      { provider, streamId }: PendingRecord,
    ) {
      const read = yield* Effect.fromNullishOr(sources?.get(`${provider} ${streamId}`)).pipe(
        Effect.flatMap((source) => openRecords(streamId, source)),
        Effect.option,
      );
      if (Option.isNone(read)) return;
      for (const { recordKey, images } of records) {
        const needed = images.filter(({ sha256 }) => wanted.has(sha256));
        if (needed.length === 0) continue;
        const files = new Map<string, Uint8Array>();
        const keep: KeepImage = (sha256, data) => files.set(sha256, data);
        // Whatever goes wrong with one session leaves its images for the next sync and the others alone.
        yield* read.value(recordKey, keep).pipe(
          Effect.map((record) => prepareForSync(redactSource(record), normalizers[provider], keep)),
          Effect.ignore,
        );
        for (const { sha256 } of needed) {
          const data = files.get(sha256);
          // Two streams can hold the same image, and only one of them sends it.
          if (data === undefined || tried.has(sha256) || !wanted.delete(sha256)) continue;
          const taken = yield* client.ingest
            .pushImage({ params: { sha256 }, payload: Stream.succeed(data) })
            .pipe(
              Effect.as(true),
              // One image must not keep the others from being sent, but a server that is down stops the sync.
              Effect.catch((error) => {
                if (isRefused(error)) return Effect.succeed(false);
                failures.push(error);
                later.add(sha256);
                return failures.length < maxFailures ? Effect.succeed(false) : Effect.fail(error);
              }),
            );
          if (!taken) {
            tried.add(sha256);
            wanted.add(sha256);
            continue;
          }
          summary.sent += 1;
          summary.bytes += data.length;
          yield* handle(sha256);
        }
      }
    }, Effect.scoped);
    const streams = Map.groupBy(open, ({ provider, streamId }) => `${provider} ${streamId}`);
    yield* Effect.forEach(
      streams.values(),
      (records) => (records[0] === undefined ? Effect.void : sendStream(records, records[0])),
      { concurrency: 4, discard: true },
    );
    yield* state.settleImages(
      page.map(({ id, images }) => {
        // A server without the record has linked none of its images, not even those it holds.
        const left = images.some(({ sha256 }) => untaken.has(sha256))
          ? images
          : images.filter(({ sha256 }) => wanted.has(sha256));
        return { id, left, lost: !left.some(({ sha256 }) => later.has(sha256)) };
      }),
    );
  }
  const [failure] = failures;
  if (failure !== undefined) yield* Effect.fail(failure);
});

/** A failure here must not fail the sync of the transcripts, which has already happened. */
export const syncImages = Effect.fn("Images.sync")(function* (
  client: ApiClient,
  machineId: MachineId,
  host: HostEnv,
  onProgress: Parameters<typeof sendImages>[3],
) {
  const state = yield* AgentState.Service;
  const summary = { sent: 0, bytes: 0 };
  const error = yield* sendImages(client, machineId, host, onProgress, summary).pipe(
    Effect.as(null),
    Effect.catch((failure) =>
      Effect.succeed(
        statusOf(failure) === 404
          ? "the server is older than this agent. Upgrade it"
          : failure.message,
      ),
    ),
  );
  return { ...summary, ...(yield* state.imageCounts()), error } satisfies ImageSyncSummary;
});
