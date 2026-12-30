import { createHash, type Hash } from "node:crypto";
import { zstdDecompressSync } from "node:zlib";

import {
  batchLimits,
  type JsonlSource,
  omitInlineBlobs,
  omitInlineImages,
  RecordKey,
  type RawRecord,
  type StreamId,
} from "@aqt/turnstash-core";
import { Effect, FileSystem, Schema } from "effect";
import type { PlatformError } from "effect/PlatformError";

import {
  type ExtractionLimits,
  maxRawBytes,
  RecordTooLarge,
  type SkippedRecord,
} from "./limits.ts";

export interface JsonlCheckpoint {
  readonly byteOffset: number;
  readonly prefixHash?: string | undefined;
  /** How many bytes `turnstash strip` took out before the offset. */
  readonly strippedBytes?: number | undefined;
}

export interface JsonlExtraction {
  readonly records: ReadonlyArray<RawRecord>;
  readonly skipped: ReadonlyArray<SkippedRecord>;
  readonly checkpoint: JsonlCheckpoint;
  readonly hasMore: boolean;
}

const newline = 0x0a;

/**
 * Ends each record that `turnstash strip` shortened, with the length its line had. A record's key is its
 * offset, so this keeps the keys of the records after it, and shows that the server has the full record.
 */
const strippedField = /[,{]"strippedBytes":(\d+)\}$/;
export const originalLength = (line: string): number | undefined => {
  const end = line.lastIndexOf("}") + 1;
  const match = strippedField.exec(line.slice(Math.max(0, end - 48), end));
  return match ? Number(match[1]) : undefined;
};

export class CompressedFileUnreadable extends Schema.TaggedError<CompressedFileUnreadable>()(
  "CompressedFileUnreadable",
  { path: Schema.String },
) {}

// The reads a JSONL page needs, so a decompressed file pages exactly like one on disk.
interface ByteSource {
  readonly size: bigint;
  readonly seek: (offset: number) => Effect.Effect<void, PlatformError>;
  readonly read: (buffer: Uint8Array) => Effect.Effect<number, PlatformError>;
}

const openFile = Effect.fn("Extract.openFile")(function* (absolutePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.open(absolutePath);
  const info = yield* file.stat;
  return {
    size: info.size,
    seek: (offset) => Effect.asVoid(file.seek(BigInt(offset), "start")),
    read: (buffer) => file.read(buffer),
  } satisfies ByteSource;
});

// Compressed files are finished sessions, so they are decompressed whole rather than streamed.
const openZstd = Effect.fn("Extract.openZstd")(function* (absolutePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const compressed = yield* fs.readFile(absolutePath);
  const bytes = yield* Effect.try({
    try: () => zstdDecompressSync(compressed),
    catch: () => new CompressedFileUnreadable({ path: absolutePath }),
  });
  let position = 0;
  return {
    size: BigInt(bytes.length),
    seek: (offset) =>
      Effect.sync(() => {
        position = offset;
      }),
    read: (buffer) =>
      Effect.sync(() => {
        const chunk = bytes.subarray(position, position + buffer.length);
        buffer.set(chunk);
        position += chunk.length;
        return chunk.length;
      }),
  } satisfies ByteSource;
});

// Offset just past the next newline at or after `from`, or null when the line is not finished yet.
// Every byte read is fed into `hash`.
const endOfLine = Effect.fn("Extract.endOfLine")(function* (
  file: ByteSource,
  from: number,
  hash: Hash,
) {
  yield* file.seek(from);
  const chunk = new Uint8Array(64 * 1024);
  let position = from;
  while (true) {
    const read = yield* file.read(chunk);
    if (read === 0) return null;
    const index = chunk.subarray(0, read).indexOf(newline);
    hash.update(chunk.subarray(0, index >= 0 ? index + 1 : read));
    if (index >= 0) return position + index + 1;
    position += read;
  }
});

// Sized for the bytes the file had at stat time, and grown if it has more by now, so an ordinary
// read does not allocate the full limit.
const readBytes = Effect.fn("Extract.readBytes")(function* (
  file: ByteSource,
  maxBytes: number,
  expectedBytes: number,
) {
  let buffer = new Uint8Array(Math.max(1, Math.min(maxBytes, expectedBytes + 1)));
  let length = 0;
  while (length < maxBytes) {
    if (length === buffer.length) {
      const grown = new Uint8Array(Math.min(maxBytes, buffer.length * 2));
      grown.set(buffer);
      buffer = grown;
    }
    const read = yield* file.read(buffer.subarray(length));
    if (read === 0) break;
    length += read;
  }
  return buffer.subarray(0, length);
});

const fitPayload = (text: string, maxBytes: number) =>
  Effect.try(() => {
    const stripped = omitInlineImages(text);
    if (Buffer.byteLength(stripped) <= maxBytes) return stripped;
    const compact = omitInlineBlobs(stripped);
    return Buffer.byteLength(compact) <= maxBytes ? compact : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

const fittedLine = Effect.fn("Extract.fittedLine")(function* (
  file: ByteSource,
  from: number,
  to: number,
  maxBytes: number,
) {
  const length = to - from;
  if (length > maxRawBytes) return undefined;
  yield* file.seek(from);
  const line = yield* readBytes(file, length, length);
  const contentEnd = line[length - 2] === 0x0d ? length - 2 : length - 1;
  const text = new TextDecoder().decode(line.subarray(0, contentEnd));
  return yield* fitPayload(text, maxBytes);
});

// A reader keeps the rolling hash and file open across pages. Checking a saved prefix costs one
// sequential read per scan, rather than rereading every previous page as the checkpoint advances.
export const openJsonl = Effect.fn("Extract.openJsonl")(function* (
  streamId: StreamId,
  absolutePath: string,
  checkpoint: JsonlCheckpoint,
  compression?: JsonlSource["compression"],
) {
  const offset = checkpoint.byteOffset;
  const file = yield* compression === "zstd" ? openZstd(absolutePath) : openFile(absolutePath);
  let start = 0;
  let removed = checkpoint.strippedBytes ?? 0;
  let hash = createHash("sha256");
  if (offset > 0 && file.size >= BigInt(offset) && checkpoint.prefixHash !== undefined) {
    const chunk = new Uint8Array(64 * 1024);
    while (start < offset) {
      const read = yield* file.read(chunk.subarray(0, Math.min(chunk.length, offset - start)));
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
      start += read;
    }
    if (start !== offset || hash.copy().digest("hex") !== checkpoint.prefixHash) {
      start = 0;
      hash = createHash("sha256");
    }
  }
  if (start === 0) removed = 0;
  const page = (rest: Partial<Omit<JsonlExtraction, "checkpoint">>): JsonlExtraction => ({
    records: [],
    skipped: [],
    hasMore: false,
    ...rest,
    checkpoint:
      start === 0
        ? { byteOffset: 0 }
        : {
            byteOffset: start,
            prefixHash: hash.copy().digest("hex"),
            ...(removed === 0 ? {} : { strippedBytes: removed }),
          },
  });

  return Effect.fn("Extract.jsonlPage")(function* (options: Partial<ExtractionLimits> = {}) {
    const limits = { ...batchLimits, ...options };
    if (file.size === BigInt(start)) return page({});
    yield* file.seek(start);
    const bytes = yield* readBytes(file, limits.maxBytes + 1, Number(file.size) - start);
    const decoder = new TextDecoder();
    const records: Array<RawRecord> = [];
    let lineStart = 0;
    for (let i = 0; i < Math.min(bytes.length, limits.maxBytes); i += 1) {
      if (bytes[i] !== newline) continue;
      const lineEnd = bytes[i - 1] === 0x0d ? i - 1 : i;
      if (lineEnd > lineStart) {
        const payload = decoder.decode(bytes.subarray(lineStart, lineEnd));
        const original = originalLength(payload);
        if (original !== undefined) removed += original - (i + 1 - lineStart);
        else if (payload.trim().length > 0) {
          const recordKey = RecordKey.make(String(start + lineStart + removed));
          records.push({ streamId, recordKey, payload });
        }
      }
      lineStart = i + 1;
      if (records.length === limits.maxRecords) break;
    }
    // A line that does not fit even without its inline blobs can never be sent. Skipping it once it is
    // complete keeps the lines after it flowing instead of failing on it every pass.
    if (lineStart === 0 && bytes.length > limits.maxBytes) {
      // An incomplete oversized line leaves both the checkpoint and its digest unchanged.
      const extended = hash.copy().update(bytes.subarray(0, limits.maxBytes));
      const end = yield* endOfLine(file, start + limits.maxBytes, extended);
      if (end === null) return page({});
      const recordKey = RecordKey.make(String(start + removed));
      const payload = yield* fittedLine(file, start, end, limits.maxBytes);
      const original = payload === undefined ? undefined : originalLength(payload);
      const bytesRead = end - start;
      start = end;
      hash = extended;
      if (original !== undefined) {
        removed += original - bytesRead;
        return page({ hasMore: BigInt(end) < file.size });
      }
      return page({
        ...(payload === undefined
          ? { skipped: [{ recordKey, bytes: bytesRead }] }
          : { records: [{ streamId, recordKey, payload }] }),
        hasMore: BigInt(end) < file.size,
      });
    }
    hash.update(bytes.subarray(0, lineStart));
    start += lineStart;
    return page({
      records,
      hasMore:
        lineStart > 0 &&
        BigInt(start) < file.size &&
        (records.length === limits.maxRecords ||
          bytes.length > limits.maxBytes ||
          BigInt(start - lineStart + bytes.length) < file.size),
    });
  });
});

export const extractWholeFile = Effect.fn("Extract.wholeFile")(function* (
  streamId: StreamId,
  absolutePath: string,
  options: Partial<ExtractionLimits> = {},
) {
  const limits = { ...batchLimits, ...options };
  const file = yield* openFile(absolutePath);
  const tooLarge = () => new RecordTooLarge({ path: absolutePath, maxBytes: limits.maxBytes });
  if (file.size > BigInt(maxRawBytes)) return yield* tooLarge();
  const bytes = yield* readBytes(file, maxRawBytes + 1, Number(file.size));
  if (bytes.length > maxRawBytes) return yield* tooLarge();
  const text = new TextDecoder().decode(bytes);
  const payload = bytes.length > limits.maxBytes ? yield* fitPayload(text, limits.maxBytes) : text;
  if (payload === undefined) return yield* tooLarge();
  return {
    streamId,
    recordKey: RecordKey.make("0"),
    payload,
  } satisfies RawRecord;
}, Effect.scoped);
