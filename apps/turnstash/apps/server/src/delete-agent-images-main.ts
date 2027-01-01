import { BunRuntime } from "@effect/platform-bun";
import { Console, Effect, Layer } from "effect";

import { deleteAgentImages } from "./agent-images.ts";
import { deleteUnlinkedBlobs } from "./blobs.ts";
import { ServerConfigLive } from "./config.ts";
import { DbLive, inTransaction, PgLive } from "./db/client.ts";

const preview = !Bun.argv.includes("--delete");
const size = (images: number, bytes: number) => `${images} images (${(bytes / 1e6).toFixed(1)} MB)`;

BunRuntime.runMain(
  Effect.gen(function* () {
    const { images, bytes, kept, keptBytes } = yield* inTransaction(deleteAgentImages(preview));
    if (!preview) yield* deleteUnlinkedBlobs();
    yield* Console.log(
      `${preview ? "Would delete" : "Deleted"} ${size(images, bytes)}. ${size(kept, keptBytes)} stay.${
        preview ? "\nNothing was changed. Add --delete to delete them for good." : ""
      }`,
    );
  }).pipe(
    Effect.provide(DbLive.pipe(Layer.provideMerge(PgLive), Layer.provideMerge(ServerConfigLive))),
  ),
);
