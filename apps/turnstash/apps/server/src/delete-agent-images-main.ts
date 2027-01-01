import { BunRuntime } from "@effect/platform-bun";
import { Console, Effect, Layer } from "effect";

import { deleteAgentImages } from "./agent-images.ts";
import { ServerConfigLive } from "./config.ts";
import { DbLive, PgLive } from "./db/client.ts";

const preview = !Bun.argv.includes("--delete");
const keepSample = Bun.argv.includes("--keep-sample");
const size = (images: number, bytes: number) => `${images} images (${(bytes / 1e6).toFixed(1)} MB)`;

BunRuntime.runMain(
  deleteAgentImages({ preview, keepSample }).pipe(
    Effect.flatMap(({ images, bytes, kept, keptBytes }) =>
      Console.log(
        `${preview ? "Would delete" : "Deleted"} ${size(images, bytes)}. ${size(kept, keptBytes)} stay.${
          preview ? "\nNothing was changed. Add --delete to delete them for good." : ""
        }`,
      ),
    ),
    Effect.provide(DbLive.pipe(Layer.provideMerge(PgLive), Layer.provideMerge(ServerConfigLive))),
  ),
);
