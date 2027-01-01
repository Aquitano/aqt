import { normalizers } from "@aqt/turnstash-providers";
import { BunHttpClient, BunHttpServer, BunRuntime } from "@effect/platform-bun";
import { Effect, Layer, Option } from "effect";
import { HttpMiddleware, HttpRouter, HttpStaticServer } from "effect/http";

import { AuthLive } from "./auth.ts";
import { checkFilesDir } from "./blobs.ts";
import { ServerConfig, ServerConfigLive } from "./config.ts";
import { DashboardRoutes } from "./dashboard-auth.ts";
import { DbLive, PgLive, runMigrations } from "./db/client.ts";
import { failureSummary } from "./db/errors.ts";
import { ApiLive } from "./http.ts";
import { callbackPath, OpenIdLive } from "./openid.ts";
import { ensureReaderRole } from "./query.ts";
import { normalizersLayer } from "./registry.ts";
import { GaugeSamplerLive, TelemetryLive } from "./telemetry.ts";
import { ensureBundledCatalog } from "./valuation.ts";
import { CleaningLive, FilesLive, PricingRefreshLive, SealingLive, WorkerLive } from "./worker.ts";

const StaticLive = Layer.unwrap(
  Effect.map(ServerConfig, (config) =>
    Option.match(config.webDist, {
      onNone: () => Layer.empty,
      onSome: (root) => HttpStaticServer.layer({ root, spa: true }),
    }),
  ),
);

// Without the reader role only the SQL endpoint fails, for example when the database user cannot create roles.
const readerRole = ensureReaderRole().pipe(
  Effect.catchTag("UnsafeReaderRole", (error) =>
    Effect.logWarning("read-only SQL is unavailable", error.message),
  ),
  Effect.catch((error) => Effect.logWarning("read-only SQL is unavailable", failureSummary(error))),
);

const Bootstrap = Layer.effectDiscard(
  Effect.andThen(checkFilesDir, runMigrations())
    .pipe(Effect.andThen(ensureBundledCatalog()))
    .pipe(Effect.andThen(readerRole)),
);

const AppLive = Layer.mergeAll(ApiLive, StaticLive, DashboardRoutes).pipe(Layer.provide(AuthLive));

// The OIDC callback URL carries the one-time authorization code, so it stays out of traces as it does logs.
const CallbackUntraced = Layer.succeed(HttpMiddleware.TracerDisabledWhen)((request) =>
  request.url.startsWith(callbackPath),
);

const ServerLive = Layer.unwrap(
  Effect.map(ServerConfig, (config) =>
    HttpRouter.serve(AppLive).pipe(
      Layer.provide(BunHttpServer.layer({ port: config.port })),
      Layer.provide(CallbackUntraced),
    ),
  ),
);

const MainLive = Layer.mergeAll(
  ServerLive,
  WorkerLive,
  SealingLive,
  CleaningLive,
  FilesLive,
  PricingRefreshLive,
  GaugeSamplerLive,
).pipe(
  Layer.provide(Bootstrap),
  Layer.provide(OpenIdLive),
  Layer.provide(Layer.mergeAll(DbLive, BunHttpClient.layer, normalizersLayer(normalizers))),
  Layer.provide(PgLive),
  Layer.provide(ServerConfigLive),
  Layer.provide(TelemetryLive.pipe(Layer.provide(BunHttpClient.layer))),
);

BunRuntime.runMain(Layer.launch(MainLive));
