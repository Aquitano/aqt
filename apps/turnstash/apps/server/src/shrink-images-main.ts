import { BunRuntime } from "@effect/platform-bun";
import { Effect, Layer } from "effect";

import { moveBlobs, shrinkImages } from "./blobs.ts";
import { ServerConfigLive } from "./config.ts";
import { DbLive, PgLive } from "./db/client.ts";

BunRuntime.runMain(
  // Images that are still in Postgres after an upgrade would keep their size.
  Effect.andThen(moveBlobs(), shrinkImages()).pipe(
    Effect.flatMap((total) => Effect.logInfo("Made the stored images smaller", total)),
    Effect.provide(DbLive.pipe(Layer.provideMerge(PgLive), Layer.provideMerge(ServerConfigLive))),
  ),
);
