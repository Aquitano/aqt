import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Schema } from "effect";

const longSide = 1568;
const quality = 60;

export class ImageNotFound extends Schema.TaggedError<ImageNotFound>()("ImageNotFound", {
  message: Schema.String,
}) {}

const extensions: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\x89PNG/, "png"],
  [/^\xff\xd8/, "jpg"],
  [/^GIF8/, "gif"],
  [/^RIFF/, "webp"],
];

// Scaled down and encoded again, unless that saves nothing or Bun cannot read the image.
const encode = async (bytes: Uint8Array) => {
  const start = Buffer.from(bytes.subarray(0, 4)).toString("latin1");
  const extension = extensions.find(([pattern]) => pattern.test(start))?.[1] ?? "bin";
  const original = { bytes, extension };
  if (extension === "gif") return original;
  try {
    const { width, height } = await new Bun.Image(bytes).metadata();
    const scale = Math.min(1, longSide / Math.max(width, height));
    const image = new Bun.Image(bytes);
    if (scale < 1) image.resize(Math.round(width * scale), Math.round(height * scale));
    const webp = await image.webp({ quality }).bytes();
    return webp.length < bytes.length ? { bytes: webp, extension: "webp" } : original;
  } catch {
    return original;
  }
};

const fileOf = async (directory: string, key: string) => {
  const folder = join(directory, key.slice(0, 2));
  const names = await readdir(folder).catch(() => []);
  const name = names.find((candidate) => candidate.startsWith(`${key}.`));
  return name === undefined ? undefined : join(folder, name);
};

export const findImage = Effect.fn("Images.find")(function* (directory: string, key: string) {
  const file = /^[0-9a-f]{16}$/.test(key)
    ? yield* Effect.promise(() => fileOf(directory, key))
    : undefined;
  return file ?? (yield* new ImageNotFound({ message: `No image ${key} in ${directory}` }));
});

/** Keeps an image once, under the start of the SHA-256 of its original bytes. Returns the bytes added. */
export const keepImage = async (directory: string, key: string, bytes: Uint8Array) => {
  if ((await fileOf(directory, key)) !== undefined) return 0;
  const image = await encode(bytes);
  const folder = join(directory, key.slice(0, 2));
  const pending = join(folder, `.${key}.${crypto.randomUUID()}.tmp`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(pending, image.bytes, { mode: 0o600 });
  await rename(pending, join(folder, `${key}.${image.extension}`));
  return image.bytes.length;
};
