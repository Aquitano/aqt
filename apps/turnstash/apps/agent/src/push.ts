import { Api } from "@aqt/turnstash-api";
import {
  batchLimits,
  encodedJsonBytes,
  type IngestBatch,
  type IngestBatchMetadata,
  type Tombstone,
  type WireRecord,
} from "@aqt/turnstash-core";
import { Effect, Option, type Redacted, Result, Schedule, type Types } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";

import { AgentState } from "./state.ts";

const retryPolicy = Schedule.exponential("500 millis").pipe(Schedule.jittered);

// Retrying resends the request, so callers whose request is not idempotent (enrolment) or who
// want a fast answer (doctor) turn it off.
export const apiClientFor = (
  serverUrl: string,
  token: Redacted.Redacted,
  {
    retry = true,
    timeout = "2 minutes",
  }: { readonly retry?: boolean; readonly timeout?: "30 seconds" | "2 minutes" } = {},
) =>
  HttpApiClient.make(Api, {
    baseUrl: serverUrl,
    transformClient: (client) => {
      const timed = client.pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
        HttpClient.transform((response, request) =>
          response.pipe(
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () =>
                Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: `no response within ${timeout}`,
                    }),
                  }),
                ),
            }),
            // A web page means that nothing behind this URL knows the endpoint.
            Effect.map((answer) =>
              answer.status === 200 && answer.headers["content-type"]?.startsWith("text/html")
                ? HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))
                : answer,
            ),
          ),
        ),
      );
      return retry
        ? timed.pipe(HttpClient.retryTransient({ schedule: retryPolicy, times: 5 }))
        : timed;
    },
  });

export type ApiClient = Effect.Success<ReturnType<typeof apiClientFor>>;

export interface PushSummary {
  readonly batches: number;
  readonly accepted: number;
  readonly duplicates: number;
  readonly replaced: number;
  readonly refused: number;
  readonly requeued: number;
  readonly tombstones: number;
}

export interface PushProgress {
  readonly sent: number;
  readonly total: number;
}

export const tombstonesSinceKey = "tombstones_since";

// The server's own BadRequest (wrong token, machine mismatch) decodes into a typed error and stays a
// failure. These statuses without that body mean a proxy or the payload schema turned the records down.
const refusedStatuses: ReadonlySet<number> = new Set([400, 413, 422]);

type PushBatchError = Effect.Error<ReturnType<ApiClient["ingest"]["pushBatch"]>>;

const isRefusal = (error: PushBatchError): boolean =>
  HttpClientError.isHttpClientError(error) && refusedStatuses.has(error.response?.status ?? 0);

const newestDeletion = (
  tombstones: ReadonlyArray<Tombstone>,
  since: string | null,
): string | null =>
  tombstones.reduce<string | null>(
    (newest, tombstone) =>
      newest === null || Date.parse(tombstone.deletedAt) > Date.parse(newest)
        ? tombstone.deletedAt
        : newest,
    since,
  );

const batchesInFlight = 2;

type Identity = Omit<IngestBatchMetadata, "batchId">;
type Report = (progress: PushProgress) => Effect.Effect<void>;

const sendBatches = Effect.fn("Agent.sendBatches")(function* (
  state: AgentState.Interface,
  client: ApiClient,
  identity: Identity,
  summary: Types.Mutable<PushSummary>,
  onProgress?: Report,
) {
  let sent = summary.accepted + summary.duplicates + summary.replaced + summary.refused;
  const total = sent + (yield* state.pendingCount());
  const reportSent = (records: number) => {
    sent += records;
    return onProgress?.({ sent, total }) ?? Effect.void;
  };
  if (total > sent) yield* reportSent(0);
  // A refused batch is split in half until the record the server turns down is alone in its batch.
  let recordLimit: number = batchLimits.maxRecords;
  const send = Effect.fn("Agent.send")(function* (batch: IngestBatch) {
    const result = yield* client.ingest.pushBatch({ payload: batch }).pipe(
      Effect.map(Option.some),
      Effect.catchIf(isRefusal, () => Effect.succeedNone),
    );
    if (Option.isNone(result)) {
      if (batch.records.length > 1) {
        recordLimit = Math.min(recordLimit, Math.ceil(batch.records.length / 2));
        yield* state.releaseBatch(batch.batchId);
      } else {
        yield* state.rejectBatch(batch.batchId, identity.agentVersion);
        recordLimit = batchLimits.maxRecords;
        summary.refused += 1;
        yield* reportSent(1);
      }
      return;
    }
    yield* state.markDelivered(batch.batchId);
    yield* reportSent(batch.records.length);
    summary.batches += 1;
    summary.accepted += result.value.accepted;
    summary.duplicates += result.value.duplicates;
    summary.replaced += result.value.replaced;
  });
  // Batches interrupted by an earlier run, or in flight in a concurrent one, are resent one at a time
  // before new ones are claimed, so the concurrent workers can never pick up the same batch id.
  while (true) {
    const pending = yield* state.pendingBatchId();
    if (pending === null) break;
    const batch = yield* state.resumeBatch(pending, identity);
    if (batch === null) continue;
    // Repack a legacy batch if replacing tiny images with metadata pushed it over the limit.
    if (encodedJsonBytes(batch) > batchLimits.maxBytes) yield* state.releaseBatch(pending);
    else yield* send(batch);
  }
  const worker = Effect.gen(function* () {
    while (true) {
      const batch = yield* state.claimBatch(
        { batchId: crypto.randomUUID(), ...identity },
        { maxRecords: recordLimit },
      );
      if (batch.records.length === 0) return;
      yield* send(batch);
    }
  });
  yield* Effect.all(
    Array.from({ length: batchesInFlight }, () => worker),
    { concurrency: batchesInFlight, discard: true },
  );
});

export const beginPush = Effect.fn("Agent.beginPush")(function* (
  client: ApiClient,
  identity: Identity,
  options: { readonly retryRefused?: boolean } = {},
) {
  const state = yield* AgentState.Service;
  const requeued = options.retryRefused ? yield* state.retryRefused() : null;
  const summary = {
    batches: 0,
    accepted: 0,
    duplicates: 0,
    replaced: 0,
    refused: 0,
    requeued: 0,
    tombstones: 0,
  };
  // Unless explicitly retried above, give refusals from older versions one more try.
  let retryOlder = requeued === null;
  const drain = Effect.fn("Agent.drain")(function* (onProgress?: Report) {
    if (retryOlder) {
      summary.requeued = yield* state.retryRefused(identity.agentVersion);
      retryOlder = false;
    }
    yield* sendBatches(state, client, identity, summary, onProgress);
  });

  let bytes = 0;
  let queued = 0;
  let failure: Effect.Error<ReturnType<typeof drain>> | undefined;
  const onCommit = Effect.fn("Agent.onCommit")(function* (
    records: ReadonlyArray<WireRecord>,
    onProgress?: Report,
  ) {
    if (failure !== undefined) return;
    queued += records.length;
    for (const record of records) bytes += Buffer.byteLength(record.payload);
    if (bytes < batchLimits.maxBytes && queued < batchesInFlight * batchLimits.maxRecords) return;
    // Keep collecting offline. A push error must not become a per-file scan warning.
    const result = yield* Effect.result(drain(onProgress));
    if (Result.isFailure(result)) failure = result.failure;
    queued = 0;
    bytes = 0;
  });

  const finish = Effect.fn("Agent.push")(function* (onProgress?: Report) {
    if (failure !== undefined) return yield* Effect.fail(failure);
    yield* drain(onProgress);
    const since = yield* state.getMeta(tombstonesSinceKey);
    const tombstones = yield* client.ingest.tombstones({ query: since === null ? {} : { since } });
    summary.tombstones = yield* state.addTombstones(tombstones);
    const newest = newestDeletion(tombstones, since);
    if (newest !== null && newest !== since) yield* state.setMeta(tombstonesSinceKey, newest);
    return summary satisfies PushSummary;
  });
  return { onCommit, finish, requeued };
});
