import { mkdir, open, readdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Schema } from "effect";

const longSide = 1568;
const quality = 60;

export class ImageNotFound extends Schema.TaggedError<ImageNotFound>()("ImageNotFound", {
  message: Schema.String,
}) {}

const toWebp = async (bytes: Uint8Array) => {
  const { width, height } = await new Bun.Image(bytes).metadata();
  const scale = Math.min(1, longSide / Math.max(width, height));
  const size = (side: number) => Math.max(1, Math.round(side * scale));
  return new Bun.Image(bytes).resize(size(width), size(height)).webp({ quality }).bytes();
};

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

// An image that Bun cannot read keeps its bytes.
const fileNames = (key: string) => [`${key}.webp`, `${key}.bin`] as const;

export const findImage = Effect.fn("Images.find")(function* (directory: string, key: string) {
  const files = /^[0-9a-f]{16}$/.test(key)
    ? fileNames(key).map((name) => join(directory, name))
    : [];
  for (const file of files) if (yield* Effect.promise(() => exists(file))) return file;
  return yield* new ImageNotFound({
    message: `No image ${key} in ${directory}. Images stay on the machine that ran the session.`,
  });
});

/** Keeps an image once and returns when it is on the disk. The key names its original bytes. */
export const keepImage = async (directory: string, key: string, bytes: Uint8Array) => {
  const [webp, original] = fileNames(key).map((name) => join(directory, name));
  if (webp === undefined || original === undefined) return;
  if ((await exists(webp)) || (await exists(original))) return;
  const small = await toWebp(bytes).catch(() => undefined);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const pending = join(directory, `.${key}.${crypto.randomUUID()}.tmp`);
  const file = await open(pending, "wx", 0o600);
  try {
    await file.writeFile(small ?? bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(pending, small === undefined ? original : webp);
};

export const storedImages = async (directory: string) => {
  const names = await readdir(directory).catch(() => []);
  const sizes = await Promise.all(
    names.map(async (name) => (await stat(join(directory, name))).size),
  );
  return { files: names.length, bytes: sizes.reduce((total, size) => total + size, 0) };
};
