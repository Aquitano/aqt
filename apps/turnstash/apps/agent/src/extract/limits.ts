import { batchLimits, type RecordKey } from "@aqt/turnstash-core";
import { Schema } from "effect";

/** Maximum source record to unpack when stripping images could bring it below the batch limit. */
export const maxRawBytes = 64 * 1024 * 1024;

export interface SkippedRecord {
  readonly recordKey: RecordKey;
  readonly bytes: number;
}

export const ExtractionLimits = Schema.Struct({
  maxBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: batchLimits.maxBytes })),
  maxRecords: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: batchLimits.maxRecords })),
});

export type ExtractionLimits = typeof ExtractionLimits.Type;

export const extractionLimits = (options: Partial<ExtractionLimits>) =>
  Schema.decodeUnknownEffect(ExtractionLimits)({ ...batchLimits, ...options });

export class RecordTooLarge extends Schema.TaggedError<RecordTooLarge>()("RecordTooLarge", {
  path: Schema.String,
  maxBytes: Schema.Natural,
}) {}
