import { Clock, Effect, Layer, Metric, Ref } from "effect";

import { repeatInBackground } from "./background.ts";
import { deleteUnlinkedBlobs, moveBlobs } from "./blobs.ts";
import { cleanIdle } from "./clean.ts";
import { ServerConfig } from "./config.ts";
import { hasDueConversations, normalizeDirty, queueStale } from "./normalize.ts";
import { deleteUnreferencedSegments, sealIdle } from "./segments.ts";
import { workerItems, workerPassMillis } from "./telemetry.ts";
import { autoRefreshPricing, hasCatalogWork, pruneValuations, valuePending } from "./valuation.ts";

const normalizeBatch = 20;
const valueBatch = 2000;

export const workOnce = Effect.fn("Worker.once")(function* () {
  const started = yield* Clock.currentTimeMillis;
  const normalized = yield* normalizeDirty(normalizeBatch);
  const valued = yield* valuePending(valueBatch);
  yield* Metric.update(workerPassMillis, (yield* Clock.currentTimeMillis) - started);
  yield* Metric.update(Metric.withAttributes(workerItems, { kind: "normalized" }), normalized);
  yield* Metric.update(Metric.withAttributes(workerItems, { kind: "valued" }), valued);
  return { normalized, valued };
});

// Idle polls run every couple of seconds, so they are checked untraced and only a pass with work is traced.
const hasWork = Effect.gen(function* () {
  return (yield* hasDueConversations()) || (yield* hasCatalogWork());
}).pipe(Effect.withTracerEnabled(false));

// Rebuilding or sealing a long conversation fills the heap with its transcript, and Bun keeps that memory while
// the server idles until the next sync.
const releaseMemory = Effect.sync(() => Bun.gc(true));

// A pass that filled its batch probably left work behind, so the next one starts at once instead of after the
// idle interval; a reprocess otherwise spent most of its time sleeping. Unpriced requests only appear in a pass
// that normalizes and a completed drain prices them all, so polling skips the full-history unpriced check; after
// startup or a failed pass the drain runs without it.
const drain = (settled: Ref.Ref<boolean>) =>
  Effect.gen(function* () {
    if ((yield* Ref.get(settled)) && !(yield* hasWork)) return;
    yield* Ref.set(settled, false);
    yield* workOnce().pipe(
      Effect.repeat({
        while: (pass) => pass.normalized >= normalizeBatch || pass.valued >= valueBatch,
      }),
    );
    yield* Ref.set(settled, true);
    yield* releaseMemory;
  });

export const WorkerLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const stale = yield* queueStale();
    if (stale > 0)
      yield* Effect.logInfo("queued conversations for re-normalization", { count: stale });
    const pruned = yield* pruneValuations();
    if (pruned > 0) yield* Effect.logInfo("pruned valuations of old catalogs", { count: pruned });
    const settled = yield* Ref.make(false);
    yield* repeatInBackground(
      drain(settled),
      `${config.workerIntervalMillis} millis`,
      "worker pass failed",
    );
  }),
);

// Conversations that stopped receiving records are sealed in the background.
export const SealingLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { sealAfterDays } = yield* ServerConfig;
    if (sealAfterDays === 0) return;
    const seal = Effect.gen(function* () {
      const sealed = yield* sealIdle(sealAfterDays);
      if (sealed.records > 0) yield* releaseMemory;
      const dropped = yield* deleteUnreferencedSegments();
      if (sealed.conversations > 0 || dropped > 0)
        yield* Effect.logInfo("sealed idle conversations", { ...sealed, dropped });
    });
    yield* repeatInBackground(seal, "1 hour", "sealing failed");
  }),
);

// Off unless the deployment sets CLEAN_AFTER_DAYS, because what it removes is gone.
export const CleaningLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { cleanAfterDays } = yield* ServerConfig;
    if (cleanAfterDays === 0) return;
    const clean = Effect.gen(function* () {
      const cleaned = yield* cleanIdle(cleanAfterDays);
      if (cleaned.sessions === 0) return;
      yield* releaseMemory;
      yield* Effect.logInfo("cleaned old sessions", cleaned);
    });
    yield* repeatInBackground(clean, "1 hour", "cleaning failed");
  }),
);

export const FilesLive = Layer.effectDiscard(
  repeatInBackground(
    Effect.andThen(deleteUnlinkedBlobs().pipe(Effect.ignore({ log: true })), moveBlobs()).pipe(
      Effect.tapErrorTag("FileError", (error) => Effect.logError("FILES_DIR failed", error)),
    ),
    "1 hour",
    "moving or deleting files failed",
  ),
);

const logUpstreamFailure = (error: { readonly message: string }) =>
  Effect.logWarning("pricing refresh failed", { message: error.message });

export const PricingRefreshLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { pricingRefreshHours } = yield* ServerConfig;
    if (pricingRefreshHours === 0) return;
    const refresh = autoRefreshPricing().pipe(
      Effect.tap((repriced) =>
        repriced.length === 0
          ? Effect.void
          : Effect.logInfo("repricing with refreshed LiteLLM catalog", { models: repriced }),
      ),
      Effect.catchTags({
        HttpClientError: logUpstreamFailure,
        SchemaError: logUpstreamFailure,
        TimeoutError: logUpstreamFailure,
      }),
    );
    yield* repeatInBackground(refresh, `${pricingRefreshHours} hours`, "pricing refresh failed");
  }),
);
