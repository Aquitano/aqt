import {
  encodedJsonBytes,
  isJsonArray,
  isJsonObject,
  type KeepImage,
  type Normalizer,
  omitInlineImages,
  parseJsonObject,
  type ProviderId,
  type RawRecord,
  redact,
  referencesOf,
  sha256Hex,
  type WireRecord,
  withJsonField,
} from "@aqt/turnstash-core";
import { normalizers } from "@aqt/turnstash-providers";

const blobColumns: Partial<Record<ProviderId, string>> = { cursor: "value", opencode: "data" };

export type PreparedRecord = RawRecord & Pick<WireRecord, "contentHash" | "redactions">;

/** Hash the redacted source before trimming so rescanning cannot replace an archived image. */
export const redactSource = (record: RawRecord): PreparedRecord => {
  const { text, count } = redact(record.payload);
  return { ...record, payload: text, contentHash: sha256Hex(text), redactions: count };
};

const compactColumn = (source: string, clean: string, column: string) => {
  const bytes = encodedJsonBytes(clean);
  if (bytes <= encodedJsonBytes(source)) return clean;

  // Escaping quotes in a decoded SQLite BLOB can cost more than base64. Only re-encode
  // the sanitized field, since the original BLOB may still contain an image.
  const row = parseJsonObject(clean);
  const field = row?.[column];
  if (!row || !(isJsonObject(field) || isJsonArray(field))) return clean;
  const compact = JSON.stringify(
    withJsonField(row, column, Buffer.from(JSON.stringify(field)).toString("base64")),
  );
  return encodedJsonBytes(compact) < bytes ? compact : clean;
};

/** SQLite BLOBs only expose their JSON to redaction once the provider decodes them. */
export const prepareForSync = (
  record: PreparedRecord,
  normalizer?: Normalizer,
  keep?: KeepImage,
): PreparedRecord => {
  const { payload, streamId } = record;
  const trimmed = normalizer?.trim?.(streamId, payload) ?? payload;
  const column = normalizer && blobColumns[normalizer.id];
  if (!column) {
    const clean = omitInlineImages(trimmed, "reference", keep);
    return clean === payload ? record : { ...record, payload: clean };
  }
  const { text, count } = redact(trimmed);
  const clean = omitInlineImages(text, "reference", keep);
  if (clean === payload) return record;
  return {
    ...record,
    payload: trimmed === payload ? clean : compactColumn(payload, clean, column),
    redactions: record.redactions + count,
  };
};

/** The images a prepared record names, also when its SQLite column was encoded again to save space. */
export const imagesOf = ({ streamId, payload }: RawRecord, normalizer: Normalizer) =>
  referencesOf(
    blobColumns[normalizer.id] ? (normalizer.trim?.(streamId, payload) ?? payload) : payload,
  );

/** Older agents can leave both claimed and unclaimed records with inline images. */
export const outboxRecord = (record: WireRecord): WireRecord => {
  const { provider } = record;
  const clean = prepareForSync(record, blobColumns[provider] ? normalizers[provider] : undefined);
  return clean === record ? record : { ...record, ...clean };
};
