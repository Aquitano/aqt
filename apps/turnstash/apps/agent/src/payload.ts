import {
  encodedJsonBytes,
  isJsonArray,
  isJsonObject,
  type Normalizer,
  omitInlineImages,
  parseJsonObject,
  type ProviderId,
  type StreamId,
  type WireRecord,
  withJsonField,
} from "@aqt/turnstash-core";
import { normalizers } from "@aqt/turnstash-providers";

const blobColumns: Partial<Record<ProviderId, string>> = { cursor: "value", opencode: "data" };

/** Strip images before comparing the two SQLite representations accepted by the server. */
export const payloadForSync = (streamId: StreamId, source: string, normalizer?: Normalizer) => {
  const trimmed = normalizer?.trim?.(streamId, source) ?? source;
  const clean = omitInlineImages(trimmed);
  if (trimmed === source) return clean;
  const column = normalizer && blobColumns[normalizer.id];
  if (!column) return clean;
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

/** Older agents can leave both claimed and unclaimed records with inline images. */
export const outboxRecord = (record: WireRecord): WireRecord => {
  const { provider, streamId, payload } = record;
  const clean = payloadForSync(
    streamId,
    payload,
    blobColumns[provider] ? normalizers[provider] : undefined,
  );
  return clean === payload ? record : { ...record, payload: clean };
};
