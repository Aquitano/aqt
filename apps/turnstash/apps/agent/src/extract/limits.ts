import type { batchLimits, RecordKey } from "@aqt/turnstash-core";
import { Schema } from "effect";

/** Maximum source record to unpack when stripping images could bring it below the batch limit. */
export const maxRawBytes = 64 * 1024 * 1024;

export interface SkippedRecord {
  readonly recordKey: RecordKey;
  readonly bytes: number;
}

export type ExtractionLimits = Record<keyof typeof batchLimits, number>;

export class RecordTooLarge extends Schema.TaggedError<RecordTooLarge>()("RecordTooLarge", {
  path: Schema.String,
  maxBytes: Schema.Natural,
}) {}
