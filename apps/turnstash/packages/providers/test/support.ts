import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type HostEnv,
  type NormalizedConversation,
  type Normalizer,
  RecordKey,
  type SourceDescriptor,
  type SourceProvider,
  type SourceRecordRow,
  type SourceRoot,
  type StreamId,
  streamIdOf,
} from "@aqt/turnstash-core";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect } from "effect";

export const fixtures = join(import.meta.dir, "fixtures");

const seenAt = "2026-09-21T12:00:00.000Z";

export const row = (
  streamId: StreamId,
  recordKey: string | number,
  payload: string,
  observedAt = seenAt,
): SourceRecordRow => ({
  streamId,
  recordKey: RecordKey.make(String(recordKey)),
  payload,
  observedAt,
});

export const jsonlRows = (
  streamId: StreamId,
  text: string,
  observedAt?: string,
): ReadonlyArray<SourceRecordRow> => {
  const rows: Array<SourceRecordRow> = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    if (line.trim() !== "") rows.push(row(streamId, offset, line, observedAt));
    offset += Buffer.byteLength(line) + 1;
  }
  return rows;
};

/** The rows the agent reads from one JSON or JSONL file of a fixture directory. */
export const fileRows = async (
  directory: string,
  root: SourceRoot,
  relativePath: string,
  observedAt?: string,
): Promise<ReadonlyArray<SourceRecordRow>> => {
  const kind = relativePath.endsWith(".jsonl") ? "jsonl" : "json";
  const streamId = streamIdOf({ kind, root, relativePath });
  const text = await Bun.file(join(directory, relativePath)).text();
  return kind === "json"
    ? [row(streamId, 0, text, observedAt)]
    : jsonlRows(streamId, text, observedAt);
};

/** Mirrors the agent's SQLite extraction: row columns as JSON with sorted keys. */
export const canonical = (columns: Record<string, unknown>): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.keys(columns)
        .sort()
        .map((key) => [key, columns[key]] as const),
    ),
  );

export const sqliteRows =
  (root: SourceRoot, relativePath: string, observedAt?: string) =>
  (table: string, columns: Record<string, unknown>, keyColumn = "id"): SourceRecordRow =>
    row(
      streamIdOf({ kind: "sqlite", root, relativePath, table, keyColumn }),
      String(columns[keyColumn]),
      canonical(columns),
      observedAt,
    );

export const normalizeWith =
  (normalizer: Normalizer) =>
  (key: string, rows: ReadonlyArray<SourceRecordRow>): NormalizedConversation => {
    const conversation = normalizer.normalize(key, rows);
    if (conversation === null) throw new Error(`expected a conversation for ${key}`);
    return conversation;
  };

export const trimWith =
  (normalizer: Normalizer) =>
  (record: SourceRecordRow): SourceRecordRow => ({
    ...record,
    payload: normalizer.trim?.(record.streamId, record.payload) ?? record.payload,
  });

export const discover = (
  source: SourceProvider,
  root: SourceRoot,
): Promise<ReadonlyArray<SourceDescriptor>> =>
  Effect.runPromise(source.discover(root).pipe(Effect.provide(BunServices.layer)));

export const rootPaths = (source: SourceProvider, host: HostEnv): ReadonlyArray<string> =>
  source.roots(host).map((root) => root.path);

export const withFiles = async (
  files: Readonly<Record<string, string | Uint8Array>>,
  body: (directory: string) => Promise<void>,
): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), "turnstash-"));
  try {
    for (const [name, content] of Object.entries(files))
      await Bun.write(join(directory, name), content);
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};
