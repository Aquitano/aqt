import { statSync } from "node:fs";

import {
  filePathOf,
  type HostEnv,
  type ImageRecord,
  type ProviderId,
  type RawRecord,
  type RecordKey,
  referencesOf,
  type SourceDescriptor,
  type SourceProvider,
  type SourceRoot,
  streamIdOf,
  type WireRecord,
} from "@aqt/turnstash-core";
import { Clock, DateTime, Effect, Option, Path, Result } from "effect";

import pkg from "../package.json" with { type: "json" };
import { type JsonlCheckpoint, openJsonl, extractWholeFile } from "./extract/jsonl.ts";
import type { SkippedRecord } from "./extract/limits.ts";
import { extractSqliteTable, type SqliteKey } from "./extract/sqlite.ts";
import { type PreparedRecord, prepareForSync, redactSource } from "./payload.ts";
import { Providers } from "./providers.ts";
import { AgentState } from "./state.ts";

export interface CollectProgress {
  readonly provider: ProviderId;
  readonly scanned: number;
  readonly total: number;
}

export interface CollectOptions {
  readonly host: HostEnv;
  readonly providers?: ReadonlyArray<ProviderId> | undefined;
  readonly dryRun?: boolean | undefined;
  readonly onProgress?: ((progress: CollectProgress) => Effect.Effect<void>) | undefined;
  readonly onCommit?: ((records: ReadonlyArray<WireRecord>) => Effect.Effect<void>) | undefined;
}

export interface CollectError {
  readonly provider: ProviderId;
  readonly path: string;
  readonly error: string;
}

export interface ProviderSummary {
  readonly streams: number;
  readonly records: number;
}

export interface CollectSummary {
  readonly byProvider: Partial<Record<ProviderId, ProviderSummary>>;
  readonly records: number;
  readonly errors: ReadonlyArray<CollectError>;
}

const describeError = (error: Error & { readonly _tag: string }): string => {
  const message =
    error.message === "" && error.cause instanceof Error ? error.cause.message : error.message;
  return message === "" ? error._tag : `${error._tag}: ${message}`;
};

// A write in the same clock tick as the scan can leave size and mtime unchanged, so a file touched
// this recently is scanned again next time rather than trusted.
const settledAfterMillis = 2000;

// Includes the agent version so an upgrade that changes extraction or redaction rescans each
// source once. Null means the source must be scanned, which also reports a file that cannot be read.
// Synchronous, because most syncs do little else than this for tens of thousands of files.
const fingerprintOf = ({ kind }: SourceDescriptor, absolutePath: string, now: number) => {
  const files = kind === "sqlite" ? [absolutePath, `${absolutePath}-wal`] : [absolutePath];
  try {
    const stats = files.map((file) => statSync(file, { throwIfNoEntry: false }));
    if (stats.some((info) => info && now - info.mtimeMs < settledAfterMillis)) return null;
    return [pkg.version, ...stats.map((info) => info && `${info.size}:${info.mtimeMs}`)].join("|");
  } catch {
    return null;
  }
};

// Lets an unchanged row skip redaction. Covers the saved content hash too, so when two overlapping syncs save
// different versions of a row, a mix of both matches neither.
const sourceHashOf = (payload: string, contentHash: string) =>
  Bun.hash(`${pkg.version}\n${contentHash}\n${payload}`).toString(36);

// Another sync can read ahead during an upload. The server discards older observations,
// so timestamp each page just before reading it.
const isoNow = Effect.map(DateTime.now, DateTime.formatIso);

const scanDescriptor = Effect.fn("Agent.scanDescriptor")(function* (
  provider: ProviderId,
  descriptor: SourceDescriptor,
  absolutePath: string,
  fingerprint: string | null,
  { dryRun, onCommit }: CollectOptions,
) {
  const state = yield* AgentState.Service;
  const normalizer = (yield* Providers).normalizers[provider];
  const streamId = streamIdOf(descriptor);
  const tombstoned = yield* state.tombstonedKeys(provider);

  const commitChanged = Effect.fn("Agent.commitChanged")(function* (
    observedAt: string,
    checkpoint: JsonlCheckpoint,
    records: ReadonlyArray<RawRecord | PreparedRecord>,
    skipped: ReadonlyArray<SkippedRecord> = [],
  ) {
    const known = yield* state.knownHashes(
      provider,
      streamId,
      records.map((record) => record.recordKey),
    );
    const sourceHashes = new Map<RecordKey, string>();
    const withImages: Array<ImageRecord> = [];
    const changed = records.flatMap((record): ReadonlyArray<WireRecord> => {
      const saved = known.get(record.recordKey);
      const prepared = "contentHash" in record;
      if (
        !prepared &&
        saved?.sourceHash &&
        saved.sourceHash === sourceHashOf(record.payload, saved.contentHash)
      )
        return [];
      const source = prepared ? record : redactSource(record);
      if (descriptor.kind === "sqlite" && !prepared)
        sourceHashes.set(record.recordKey, sourceHashOf(record.payload, source.contentHash));
      if (tombstoned.size > 0) {
        const key = normalizer.conversationKeyOf(streamId, source.payload);
        if (Option.isSome(key) && tombstoned.has(key.value)) return [];
      }
      const ready = prepared ? source : prepareForSync(source, normalizer);
      const { recordKey, contentHash } = ready;
      const images = referencesOf(ready.payload);
      if (images.length > 0)
        withImages.push({ provider, streamId, recordKey, contentHash, images });
      if (saved?.contentHash === contentHash) return [];
      return [{ ...ready, provider, observedAt }];
    });
    if (!dryRun) {
      yield* state.commitScan(
        provider,
        streamId,
        checkpoint,
        changed,
        observedAt,
        skipped,
        sourceHashes,
        withImages,
      );
      if (onCommit && changed.length > 0) yield* onCommit(changed);
    }
    return changed.length;
  });

  let records = 0;
  switch (descriptor.kind) {
    case "jsonl": {
      yield* Effect.gen(function* () {
        const readPage = yield* openJsonl(
          streamId,
          absolutePath,
          yield* state.streamCheckpoint(provider, streamId),
          descriptor.compression,
        );
        while (true) {
          const observedAt = yield* isoNow;
          const page = yield* readPage();
          records += yield* commitChanged(observedAt, page.checkpoint, page.records, page.skipped);
          if (!page.hasMore) break;
        }
      }).pipe(Effect.scoped);
      break;
    }
    case "json": {
      const observedAt = yield* isoNow;
      const extracted =
        descriptor.readRecords === undefined
          ? [yield* extractWholeFile(streamId, absolutePath)]
          : yield* descriptor.readRecords(streamId, absolutePath);
      records += yield* commitChanged(observedAt, { byteOffset: 0 }, extracted);
      break;
    }
    case "sqlite": {
      let after: SqliteKey | undefined;
      while (true) {
        const observedAt = yield* isoNow;
        const page = yield* extractSqliteTable(streamId, absolutePath, descriptor, {
          ...(after === undefined ? {} : { after }),
          normalizer,
        });
        records += yield* commitChanged(observedAt, { byteOffset: 0 }, page.records, page.skipped);
        if (page.nextKey === null) break;
        after = page.nextKey;
      }
      break;
    }
  }
  if (!dryRun && fingerprint !== null)
    yield* state.markScanned(provider, streamId, fingerprint, yield* isoNow);
  return records;
});

const scanRoot = Effect.fn("Agent.scanRoot")(function* (
  source: SourceProvider,
  root: SourceRoot,
  options: CollectOptions,
) {
  const errors: Array<CollectError> = [];
  const onProgress = options.onProgress ?? (() => Effect.void);
  yield* onProgress({ provider: source.id, scanned: 0, total: 0 });
  const discovered = yield* source.discover(root).pipe(Effect.result);
  if (Result.isFailure(discovered)) {
    errors.push({ provider: source.id, path: root.path, error: describeError(discovered.failure) });
    return { streams: 0, records: 0, errors };
  }
  const path = yield* Path.Path;
  const saved = yield* (yield* AgentState.Service).fingerprints(source.id);
  let records = 0;
  for (const [index, descriptor] of discovered.success.entries()) {
    const absolutePath = path.join(descriptor.root.path, filePathOf(descriptor));
    const fingerprint = fingerprintOf(descriptor, absolutePath, yield* Clock.currentTimeMillis);
    if (fingerprint !== null && saved.get(streamIdOf(descriptor)) === fingerprint) continue;
    yield* onProgress({ provider: source.id, scanned: index, total: discovered.success.length });
    const scanned = yield* scanDescriptor(
      source.id,
      descriptor,
      absolutePath,
      fingerprint,
      options,
    ).pipe(Effect.result);
    if (Result.isFailure(scanned)) {
      errors.push({
        provider: source.id,
        path: `${root.path}/${filePathOf(descriptor)}`,
        error: describeError(scanned.failure),
      });
    } else {
      records += scanned.success;
    }
  }
  return { streams: discovered.success.length, records, errors };
});

/** Holds since when the server is offered every image of a provider's sessions, or nothing if one was unreadable. */
export const imagesReadKey = (provider: ProviderId) => `images_read_${provider}`;

export const collect = Effect.fn("Agent.collect")(function* (options: CollectOptions) {
  const { sources } = yield* Providers;
  const state = yield* AgentState.Service;
  const selected = sources.filter(
    (source) => options.providers === undefined || options.providers.includes(source.id),
  );
  const byProvider: Partial<Record<ProviderId, ProviderSummary>> = {};
  const errors: Array<CollectError> = [];
  let records = 0;
  for (const source of selected) {
    const summary = { streams: 0, records: 0 };
    const startedAt = yield* isoNow;
    const failedBefore = errors.length;
    for (const root of source.roots(options.host)) {
      const scanned = yield* scanRoot(source, root, options);
      summary.streams += scanned.streams;
      summary.records += scanned.records;
      errors.push(...scanned.errors);
    }
    if (!options.dryRun)
      yield* state.setMeta(
        imagesReadKey(source.id),
        errors.length === failedBefore ? startedAt : "",
      );
    byProvider[source.id] = summary;
    records += summary.records;
  }
  return { byProvider, records, errors } satisfies CollectSummary;
});
