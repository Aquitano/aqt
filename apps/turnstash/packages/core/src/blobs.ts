import { Predicate, Result, Schema } from "effect";

import { sha256Hex } from "./hash.ts";
import type { ImageReference } from "./images.ts";
import { isJsonArray, isJsonObject, jsonStringAt, parseJson } from "./json.ts";
import { ContentHash } from "./records.ts";

// The agent sends the digest without the bytes, and uploads the file on its own.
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

type MarkerOf = (base64: string, mediaType: string | undefined) => OmittedBlob;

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
const svgUri = /^data:image\/svg\+xml(?:;(?!base64)[^;,\s]*)*,([^]*)$/i;
const imageData = /data:image\/[\w.+-]+(?:;[^,\s]*)?,(?:<svg\b[\s\S]*?<\/svg>|[^\s"'<>()[\]{}]+)/gi;
const encodedImage = new RegExp(
  String.raw`(?<![\w+/-])(?:${imageSignature.source})${encodedBody}`,
  "g",
);
const imageType = /^image\//i;
const imageFields = new Set(["data", "base64", "bytes"]);

type MapFields = (
  value: Schema.JsonObject | Schema.JsonArray,
  map: (key: string, item: Schema.Json) => Schema.Json,
) => Schema.Json;

const jsonToken = (value: Schema.Json) =>
  isJsonArray(value) || isJsonObject(value) ? value : JSON.stringify(value);

// Bun can parse deeper JSON than it can stringify. Fall back to an explicit stack for
// those records, leaving string escaping and primitive encoding to the native serializer.
const serializeJson = (root: Schema.Json) => {
  const encoded = Result.try(() => JSON.stringify(root));
  if (Result.isSuccess(encoded)) return encoded.success;
  const chunks: Array<string> = [];
  const stack = [jsonToken(root)];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) break;
    if (Predicate.isString(item)) {
      chunks.push(item);
      continue;
    }
    const array = isJsonArray(item);
    chunks.push(array ? "[" : "{");
    stack.push(array ? "]" : "}");
    const entries = Object.entries<Schema.Json>(item);
    for (let entry = entries.pop(); entry; entry = entries.pop()) {
      const [key, value] = entry;
      stack.push(jsonToken(value));
      if (!array) stack.push(JSON.stringify(key) + ":");
      if (entries.length > 0) stack.push(",");
    }
  }
  return chunks.join("");
};

// Only the freshly parsed tree is mutable. Queue each container so deeply nested tool data
// cannot exhaust the call stack, and keep the original spelling of unchanged JSON.
const rewriteJson = (
  text: string,
  rewrite: (value: Schema.Json, fields: MapFields) => Schema.Json,
) => {
  const parsed = parseJson(text);
  if (parsed === undefined) return undefined;
  const pending: Array<() => void> = [];
  let changed = false;
  const fields: MapFields = (value, map) => {
    pending.push(() => {
      for (const [key, item] of Object.entries<Schema.Json>(value)) {
        const next = map(key, item);
        if (next === item) continue;
        Reflect.set(value, key, next);
        changed = true;
      }
    });
    return value;
  };
  const root = rewrite(parsed, fields);
  while (pending.length > 0) pending.pop()?.();
  return changed || root !== parsed ? serializeJson(root) : text;
};

const byte = (value: Schema.Json): value is number =>
  Predicate.isNumber(value) && Number.isInteger(value) && value >= 0 && value <= 255;

const blobReference = (bytes: Uint8Array, mediaType: string | undefined) => ({
  omitted: "base64" as const,
  bytes: bytes.length,
  sha256: sha256Hex(bytes),
  ...(mediaType ? { mediaType } : {}),
});

const imageReference = (data: Uint8Array, mediaType: string | undefined, keep?: KeepImage) => {
  const reference = blobReference(data, mediaType);
  keep?.(reference.sha256, data);
  return reference;
};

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
  } else if (/^data:image\/svg\+xml[;,]/i.test(encoded)) {
    const close = data.lastIndexOf("</svg>");
    if (close >= 0) size = close + "</svg>".length;
    else {
      const start = data.indexOf("<svg");
      const end = data.indexOf(">", start);
      if (start < 0 || end < 0 || data[end - 1] !== 0x2f) return undefined;
      size = end + 1;
    }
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

/** Receives the bytes of every image that a marker replaces. */
export type KeepImage = (sha256: string, data: Uint8Array) => void;

const imageMarker = (uri: string, keep?: KeepImage) => {
  const svg = svgUri.exec(uri)?.[1];
  if (svg !== undefined) {
    const text = Result.getOrUndefined(Result.try(() => decodeURIComponent(svg)));
    return text !== undefined && /^\s*<[^]*>\s*$/.test(text)
      ? imageReference(Buffer.from(text), "image/svg+xml", keep)
      : undefined;
  }
  const match = imageUri.exec(uri);
  const encoded = match?.[2];
  if (!match || !encoded || afterImage(uri)) return undefined;
  const body = decodeBody(encoded);
  if (!body) return undefined;
  const mime = match[1]?.slice(5).split(";", 1)[0]?.toLowerCase();
  return isBase64Text(body) ? imageReference(Buffer.from(body, "base64"), mime, keep) : undefined;
};

type ImageMode = "reference" | "placeholder";

const withoutImages = (
  value: Schema.Json,
  fields: MapFields,
  mode: ImageMode,
  keep?: KeepImage,
  inImage = false,
): Schema.Json => {
  if (Predicate.isString(value))
    return (
      (mode === "reference" ? imageMarker(value, keep) : undefined) ??
      omitInlineImages(value, mode, keep)
    );
  if (isJsonArray(value))
    return fields(value, (_, item) => withoutImages(item, fields, mode, keep, inImage));
  if (!isJsonObject(value)) return value;
  const type = jsonStringAt(value, "type", "kind");
  const mime =
    jsonStringAt(value, ...mediaTypeKeys, "contentType", "content_type") ??
    (type?.includes("/") ? type : undefined);
  const image =
    mime !== undefined
      ? imageType.test(mime)
      : inImage || type === "image" || type === "input_image" || type === "image_generation_call";
  const base64 = type === "base64" || jsonStringAt(value, "encoding", "format") === "base64";
  return fields(value, (key, item) => {
    const source = key === "image_url" || key === "image" || (image && key === "source");
    const payload =
      key === "b64_json" ||
      (image && imageFields.has(key)) ||
      (key === "result" && type === "image_generation_call") ||
      (image && (key === "value" || key === "result") && (base64 || isJsonArray(item))) ||
      ((key === "data" || key === "base64" || key === "result") &&
        Predicate.isString(item) &&
        item.search(imageSignature) === 0);
    if ((payload || source) && (mime === undefined || image)) {
      if (isJsonArray(item) && item.every(byte))
        return mode === "reference" ? imageReference(new Uint8Array(item), mime, keep) : [];
      if (
        Predicate.isString(item) &&
        (payload || image || item.endsWith("=") || item.length > 64)
      ) {
        const body = item.replace(/\s+/g, "");
        if (isBase64Text(body))
          return mode === "reference"
            ? imageReference(Buffer.from(body, "base64"), mime, keep)
            : "[image]";
      }
    }
    return withoutImages(item, fields, mode, keep, source || key === "images");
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
export const omitInlineImages = (
  text: string,
  mode: ImageMode = "reference",
  keep?: KeepImage,
): string => {
  if (!imageHint.test(text)) return text;
  const first = text.trimStart()[0];
  if (first === "{" || first === "[") {
    const clean = rewriteJson(text, (value, fields) => withoutImages(value, fields, mode, keep));
    if (clean !== undefined) return clean;
  }
  return text
    .replace(base64Uri, imagePlaceholder)
    .replace(imageData, "[image]")
    .replace(encodedImage, imagePlaceholder);
};

const withoutBlobs = (
  value: Schema.Json,
  fields: MapFields,
  marker: MarkerOf,
  minChars: number,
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
    return fields(value, (_, item) => withoutBlobs(item, fields, marker, minChars));
  if (!isJsonObject(value)) return value;
  return fields(value, (key, item) =>
    isBlob(value, key, item, minChars)
      ? marker(item, undefined)
      : withoutBlobs(item, fields, marker, minChars),
  );
};

const replaceBlobs = (payload: string, marker: MarkerOf, minChars: number): string => {
  if (payload.length <= minChars) return payload;
  return (
    rewriteJson(payload, (value, fields) => withoutBlobs(value, fields, marker, minChars)) ??
    payload
  );
};

export const omitInlineBlobs = (payload: string, keep?: KeepImage): string =>
  replaceBlobs(
    payload,
    (base64, mediaType) => imageReference(Buffer.from(base64, "base64"), mediaType, keep),
    minBlobChars,
  );

// Tool output can hold JSON as text, so a marker's quotes may be escaped any number of times.
const markerText =
  /(?<!\\)(\\*)"omitted\1":\1"base64\1",\1"bytes\1":(\d{1,12})(?:,\1"mediaType\1":\1"[^"\\]*\1")?(?:,\1"sha256\1":\1"([0-9a-f]{64})\1")?/g;

/** Whether text holds a marker, also one that was stored without a digest and gets it later. */
export const mentionsFile = (text: string): boolean => text.search(markerText) !== -1;

/** The files that the markers in a record name, in the order of the markers. */
export const referencesOf = (payload: string): ReadonlyArray<ImageReference> =>
  [...payload.matchAll(markerText)].flatMap(([, , bytes, sha256]) =>
    sha256 === undefined ? [] : [{ sha256, bytes: Number(bytes) }],
  );

/** Adds the digests to markers that were stored without one, given the references of the same record. */
export const nameReferences = (
  payload: string,
  references: ReadonlyArray<ImageReference>,
): string => {
  let next = 0;
  return payload.replace(markerText, (marker, quote: string, bytes: string, sha256?: string) => {
    const index = references.findIndex((file, position) =>
      sha256 === undefined
        ? position >= next && file.bytes === Number(bytes)
        : file.sha256 === sha256,
    );
    const file = references[index];
    if (file === undefined) return marker;
    next = Math.max(next, index + 1);
    return sha256 === undefined
      ? `${marker},${quote}"sha256${quote}":${quote}"${file.sha256}${quote}"`
      : marker;
  });
};

// The payload with each blob's marker naming its file by sha256, and the files it held, once each.
export const extractInlineBlobs = (payload: string) => {
  const blobs = new Map<string, Buffer>();
  const stripped = replaceBlobs(
    payload,
    (base64, mediaType) => {
      const data = Buffer.from(base64, "base64");
      const marker = blobReference(data, mediaType);
      blobs.set(marker.sha256, data);
      return marker;
    },
    0,
  );
  const sha256s = new Set(referencesOf(stripped).map(({ sha256 }) => sha256));
  return { payload: stripped, blobs, sha256s };
};

// The stored file an image part can show, once its data has been moved out of the record.
export const storedBlobOf = (data: Schema.Json | undefined) =>
  isOmittedBlob(data) && data.sha256 !== undefined ? { sha256: data.sha256 } : {};
