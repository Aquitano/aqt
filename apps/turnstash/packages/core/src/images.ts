import { Schema } from "effect";

import { ContentHash, MachineId, WireRecord } from "./records.ts";

/** The largest image an agent sends and the server takes. */
export const maxImageBytes = 48 * 1024 * 1024;

export const maxImageRecords = 200;

export const ImageReference = Schema.Struct({ sha256: ContentHash, bytes: Schema.Natural });
export type ImageReference = typeof ImageReference.Type;

/** The digest of an image, or enough of its start to tell it apart. Agents read the short form. */
export const ImageKey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16,64}$/));
export const imageKeyOf = (sha256: string) => sha256.slice(0, 16);

/** A record with every image its markers name, in their order. */
export const ImageRecord = Schema.Struct({
  provider: WireRecord.fields.provider,
  streamId: WireRecord.fields.streamId,
  recordKey: WireRecord.fields.recordKey,
  contentHash: ContentHash,
  images: Schema.Array(ImageReference),
});
export type ImageRecord = typeof ImageRecord.Type;

export const ImageBatch = Schema.Struct({
  machineId: MachineId,
  records: Schema.Array(ImageRecord).check(Schema.isMaxLength(maxImageRecords)),
});
export type ImageBatch = typeof ImageBatch.Type;

const signatures = [
  ["image/png", /^\x89PNG\r\n\x1a\n/],
  ["image/jpeg", /^\xff\xd8\xff/],
  ["image/gif", /^GIF8[79]a/],
  ["image/webp", /^RIFF[^]{4}WEBP/],
  ["image/bmp", /^BM/],
  ["application/pdf", /^%PDF-/],
] as const;

/** The type of a file by its first bytes, never by what a record claims. */
export const fileTypeOf = (data: Uint8Array): (typeof signatures)[number][0] | undefined => {
  const start = Buffer.from(data.subarray(0, 12)).toString("latin1");
  return signatures.find(([, signature]) => signature.test(start))?.[0];
};
