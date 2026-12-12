import { Predicate, Result, Schema } from "effect";

import { sha256Hex } from "./hash.ts";
import { isJsonArray, isJsonObject, jsonStringAt, parseJson } from "./json.ts";
import { ContentHash } from "./records.ts";

// The agent sends the digest without the bytes. In storage a digest always names a linked file.
export const OmittedBlob = Schema.Struct({
  omitted: Schema.Literal("base64"),
  bytes: Schema.Natural,
  mediaType: Schema.optionalKey(Schema.String),
  sha256: Schema.optionalKey(ContentHash),
});
export type OmittedBlob = typeof OmittedBlob.Type;
export const isOmittedBlob = Schema.is(OmittedBlob);

const minBlobChars = 1024;
const dataUri = /^data:([^;,]*);base64,/;
const base64Text = /^[A-Za-z0-9+/_-]+={0,2}$/;
const isBase64Text = (value: string): boolean =>
  base64Text.test(value) &&
  (value.length % 4 === 0 || (!value.endsWith("=") && value.length % 4 !== 1));
const mediaTypeKeys = ["mediaType", "mimeType", "media_type", "mime_type", "mime"];

const decodedBytes = (base64: string): number =>
  Math.floor((base64.replace(/=+$/, "").length * 3) / 4);

type MarkerOf = (base64: string, mediaType: string | undefined) => OmittedBlob;

const markerOf: MarkerOf = (base64, mediaType) => ({
  omitted: "base64",
  bytes: decodedBytes(base64),
  ...(mediaType === undefined || mediaType === "" ? {} : { mediaType }),
});

// Claude image and document sources ({type: "base64", data}), Claude Read results ({base64}), MCP and Pi
// images ({data, mimeType}) and data: URIs. Thinking signatures are base64 too and are kept, so a blob is
// recognised by where it sits, and only base64 text there is replaced.
const isBlobField = (object: Schema.JsonObject, key: string): boolean =>
  key === "base64" ||
  (key === "data" &&
    (object["type"] === "base64" ||
      mediaTypeKeys.some((name) => Predicate.isString(object[name]))));

const isBlob = (
  object: Schema.JsonObject,
  key: string,
  value: Schema.Json,
  minChars: number,
): value is string =>
  isBlobField(object, key) &&
  Predicate.isString(value) &&
  value.length > minChars &&
  isBase64Text(value);

const imageSignature = /iVBORw0KGgo|\/9j\/|_9j_|R0lGOD[dl]h|UklGR[\w+/-]{6}XRUJQ/;
const imageHint = new RegExp(String.raw`image|base64|b64_json|${imageSignature.source}|\\u00`, "i");
const encodedBody = String.raw`[\w+/%-]+(?:[ \t]*\r?\n[ \t]*[\w+/%-]+)*={0,2}`;
const imagePrefix = /data:image\/[\w.+-]+(?:;[^;,\s]+)*;base64,(?:[ \t]*\r?\n[ \t]*)?/i;
const base64Uri = new RegExp(imagePrefix.source + encodedBody, "gi");
const imageUri = new RegExp(`^(${imagePrefix.source})(${encodedBody})$`, "i");
const imageData = /data:image\/[\w.+-]+(?:;[^,\s]*)?,(?:<svg\b[\s\S]*?<\/svg>|[^\s"'<>()[\]{}]+)/gi;
const encodedImage = new RegExp(
  String.raw`(?<![\w+/-])(?:${imageSignature.source})${encodedBody}`,
  "g",
);
const imageType = /^image\//i;
const imageFields = new Set(["data", "base64", "value", "bytes", "result"]);

const mapItems = (values: Schema.JsonArray, f: (item: Schema.Json) => Schema.Json) => {
  const items = values.map(f);
  return items.some((item, index) => item !== values[index]) ? items : values;
};

const mapFields = (
  value: Schema.JsonObject,
  f: (key: string, item: Schema.Json) => Schema.Json,
) => {
  const entries = Object.entries(value).map(([key, item]) => [key, f(key, item)] as const);
  return entries.some(([key, item]) => item !== value[key]) ? Object.fromEntries(entries) : value;
};

const byte = (value: Schema.Json): value is number =>
  Predicate.isNumber(value) && Number.isInteger(value) && value >= 0 && value <= 255;

const blobReference = (bytes: Uint8Array, mediaType: string | undefined) => ({
  omitted: "base64" as const,
  bytes: bytes.length,
  sha256: sha256Hex(bytes),
  ...(mediaType ? { mediaType } : {}),
});

const imageTrailers = [
  [/^iVBORw0KGgo/, Uint8Array.of(0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82)],
  [/^R0lGOD[dl]h/, Uint8Array.of(0, 0x3b)],
  [/^(?:\/9j\/|_9j_)/, Uint8Array.of(0xff, 0xd9)],
] as const;

// Base64 is ASCII. Only decode escapes, since the text following an image can contain a literal %.
const decodeBody = (body: string) => {
  const decoded = body.includes("%")
    ? body.replace(/%([\da-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
    : body;
  return decoded.replace(/\s+/g, "");
};

// An unpadded image and the next line of prose can both be valid base64. Only split at a line
// break aligned with the file's end, even when other lines wrap inside the image.
const afterImage = (encoded: string): string | undefined => {
  if (!encoded.includes("\n")) return undefined;
  const padding = /%3d(?:[ \t]|%(?:0[9a-d]|20))*(?=\r?\n)/i.exec(encoded);
  if (padding) return encoded.slice(padding.index + padding[0].length);
  const source = encoded.replace(imagePrefix, "");
  const body = decodeBody(source);
  const data = Buffer.from(body, "base64");
  let size: number;
  if (body.startsWith("UklGR") && data.length >= 12) {
    size = data.readUInt32LE(4) + 8;
  } else {
    const trailer = imageTrailers.find(([start]) => start.test(body))?.[1];
    if (!trailer) return undefined;
    const end = data.lastIndexOf(trailer);
    if (end < 0) return undefined;
    size = end + trailer.length;
  }
  let remaining = Math.ceil((size * 4) / 3);
  if (remaining === body.length || body[remaining] === "=") return "";
  let start = 0;
  for (const wrap of source.matchAll(/[ \t]*\r?\n[ \t]*/g)) {
    remaining -= decodeBody(source.slice(start, wrap.index)).length;
    if (remaining === 0) return source.slice(wrap.index);
    if (remaining < 0) break;
    start = wrap.index + wrap[0].length;
  }
  return undefined;
};

const imageMarker = (uri: string) => {
  const match = imageUri.exec(uri);
  const encoded = match?.[2];
  if (!match || !encoded || afterImage(encoded)) return undefined;
  const body = decodeBody(encoded);
  if (!body) return undefined;
  const mime = match[1]?.slice(5).split(";", 1)[0]?.toLowerCase();
  return isBase64Text(body) ? blobReference(Buffer.from(body, "base64"), mime) : undefined;
};

type ImageMode = "reference" | "placeholder";

const withoutImages = (value: Schema.Json, mode: ImageMode, inImage = false): Schema.Json => {
  if (Predicate.isString(value))
    return (mode === "reference" ? imageMarker(value) : undefined) ?? omitInlineImages(value, mode);
  if (isJsonArray(value)) return mapItems(value, (item) => withoutImages(item, mode, inImage));
  if (!isJsonObject(value)) return value;
  const type = jsonStringAt(value, "type", "kind");
  const mime = jsonStringAt(value, ...mediaTypeKeys) ?? (type?.includes("/") ? type : undefined);
  const image =
    mime !== undefined
      ? imageType.test(mime)
      : inImage || type === "image" || type === "input_image" || type === "image_generation_call";
  return mapFields(value, (key, item) => {
    const source = key === "image_url" || key === "image" || (image && key === "source");
    const payload =
      key === "b64_json" ||
      (image && imageFields.has(key)) ||
      ((key === "data" || key === "base64") &&
        Predicate.isString(item) &&
        item.search(imageSignature) === 0);
    if ((payload || source) && (mime === undefined || image)) {
      if (isJsonArray(item) && item.every(byte))
        return mode === "reference" ? blobReference(new Uint8Array(item), mime) : [];
      if (
        Predicate.isString(item) &&
        (payload || image || item.endsWith("=") || item.length > 64)
      ) {
        const body = item.replace(/\s+/g, "");
        if (isBase64Text(body))
          return mode === "reference"
            ? blobReference(Buffer.from(body, "base64"), mime)
            : "[image]";
      }
    }
    return withoutImages(item, mode, source || key === "images");
  });
};

const imagePlaceholder = (match: string, offset: number, text: string) => {
  const rest = afterImage(match);
  if (rest !== undefined) return "[image]" + rest;
  if (/[ \t.,:;!?]/.test(text.charAt(offset + match.length))) {
    const word = /\r?\n[ \t]*(?:[A-Z]|[A-Z]?[a-z]+)$/.exec(match);
    if (word) return "[image]" + word[0];
  }
  return "[image]";
};

/** Strip image bodies from transcript records, embedded tool JSON and plain text. */
export const omitInlineImages = (text: string, mode: ImageMode = "reference"): string => {
  if (!imageHint.test(text)) return text;
  const first = text.trimStart()[0];
  if (first === "{" || first === "[") {
    const parsed = parseJson(text);
    if (parsed !== undefined) {
      const clean = withoutImages(parsed, mode);
      return clean === parsed ? text : JSON.stringify(clean);
    }
  }
  return text
    .replace(base64Uri, imagePlaceholder)
    .replace(imageData, "[image]")
    .replace(encodedImage, imagePlaceholder);
};

// Returns the value itself when nothing inside it changed.
const withoutBlobs = (
  value: Schema.Json,
  marker: MarkerOf,
  minChars: number,
  reference?: (value: OmittedBlob) => OmittedBlob,
): Schema.Json => {
  if (Predicate.isString(value)) {
    const match = value.length > minChars ? dataUri.exec(value) : null;
    if (match === null) return value;
    const decoded = Result.try(() => decodeURIComponent(value.slice(match[0].length)));
    return Result.isFailure(decoded) ||
      decoded.success.length === 0 ||
      !isBase64Text(decoded.success)
      ? value
      : marker(decoded.success, match[1]);
  }
  if (isJsonArray(value))
    return mapItems(value, (item) => withoutBlobs(item, marker, minChars, reference));
  if (!isJsonObject(value)) return value;
  if (reference && isOmittedBlob(value)) return reference(value);
  return mapFields(value, (key, item) =>
    isBlob(value, key, item, minChars)
      ? marker(item, undefined)
      : withoutBlobs(item, marker, minChars, reference),
  );
};

const replaceBlobs = (
  payload: string,
  marker: MarkerOf,
  minChars: number,
  reference?: (value: OmittedBlob) => OmittedBlob,
): string => {
  if (payload.length <= minChars) return payload;
  const parsed = parseJson(payload);
  if (parsed === undefined) return payload;
  const stripped = withoutBlobs(parsed, marker, minChars, reference);
  return stripped === parsed ? payload : JSON.stringify(stripped);
};

export const omitInlineBlobs = (payload: string): string =>
  replaceBlobs(payload, markerOf, minBlobChars);

// The payload with each blob's marker naming its file by sha256, and the files it held, once each.
export const extractInlineBlobs = (payload: string, linked?: ReadonlySet<string>) => {
  const blobs = new Map<string, Buffer>();
  const sha256s = new Set<string>();
  const stripped = replaceBlobs(
    payload,
    (base64, mediaType) => {
      const data = Buffer.from(base64, "base64");
      const marker = blobReference(data, mediaType);
      blobs.set(marker.sha256, data);
      sha256s.add(marker.sha256);
      return marker;
    },
    0,
    (value) => {
      const { sha256, ...omitted } = value;
      if (sha256 === undefined) return value;
      if (linked && !linked.has(sha256)) return omitted;
      sha256s.add(sha256);
      return value;
    },
  );
  return { payload: stripped, blobs, sha256s };
};

// The stored file an image part can show, once its data has been moved out of the record.
export const storedBlobOf = (data: Schema.Json | undefined) =>
  isOmittedBlob(data) && data.sha256 !== undefined ? { sha256: data.sha256 } : {};
