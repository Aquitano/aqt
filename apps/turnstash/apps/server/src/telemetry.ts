import { providerIds } from "@aqt/turnstash-core";
import { sql } from "drizzle-orm";
import { Cause, Config, type Duration, Effect, Layer, Metric, Schedule } from "effect";
import { Otlp, OtlpSerialization } from "effect/observability";

import { serverVersion } from "./config.ts";
import { Db } from "./db/client.ts";
import { failureSummary } from "./db/errors.ts";

// Off unless the deployment sets OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_{TRACES,LOGS,METRICS}_EXPORTER=otlp.
// Logs still go to the console as well, so `docker logs` keeps working.
export const TelemetryLive = Otlp.layerFromConfig({
  resource: { serviceName: "turnstash-server", serviceVersion: serverVersion },
  loggerMergeWithExisting: true,
}).pipe(Layer.provide(OtlpSerialization.layerJson));

export const recordsIngested = Metric.counter("turnstash.ingest.records", {
  description: "Records received from agents, by machine, provider and outcome",
  incremental: true,
});

export const batchesIngested = Metric.counter("turnstash.ingest.batches", {
  description: "Batches accepted from agents, by machine",
  incremental: true,
});

export const normalizeFailures = Metric.counter("turnstash.normalize.failures", {
  description: "Conversations that failed to normalize and were put into backoff",
  incremental: true,
});

export const workerPassMillis = Metric.histogram("turnstash.worker.pass.duration", {
  description: "Duration of one worker pass in milliseconds",
  boundaries: [10, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000],
});

export const workerItems = Metric.counter("turnstash.worker.items", {
  description: "Conversations normalized and requests priced by the worker, by kind",
  incremental: true,
});

const queueDepth = Metric.gauge("turnstash.queue.depth", {
  description: "Dirty conversations waiting for the worker, by state (due or backoff)",
});
export const archiveRows = Metric.gauge("turnstash.archive.rows", {
  description: "Rows in the archive, by table",
});
export const unpricedRequests = Metric.gauge("turnstash.requests.unpriced", {
  description: "Requests without an active valuation",
});
const machineSyncAge = Metric.gauge("turnstash.machine.sync_age", {
  description: "Seconds since each machine last contacted the server",
});
const costUsd = Metric.gauge("turnstash.cost.usd", {
  description: "API-equivalent cost so far in the current UTC day or month, by provider and period",
});

interface Queue extends Record<string, unknown> {
  readonly due: string;
  readonly backoff: string;
}

const sampleQueue = Effect.fn("Telemetry.sampleQueue")(function* () {
  const db = yield* Db;
  const [queue] = yield* db.execute<Queue>(
    sql`select
      count(*) filter (where marked_at <= now()) as due,
      count(*) filter (where marked_at > now() and attempts > 0) as backoff
    from dirty_conversations`,
    "objects",
  );
  if (queue !== undefined)
    for (const state of ["due", "backoff"] as const)
      yield* Metric.update(Metric.withAttributes(queueDepth, { state }), Number(queue[state]));
  const machines = yield* db.execute<{ name: string; age: string | null }>(
    sql`select name, extract(epoch from now() - last_seen_at)::bigint as age from machines`,
    "objects",
  );
  for (const machine of machines)
    if (machine.age !== null)
      yield* Metric.update(
        Metric.withAttributes(machineSyncAge, { machine: machine.name }),
        Number(machine.age),
      );
});

interface Totals extends Record<string, unknown> {
  readonly unpriced: string;
  readonly conversations: string;
  readonly messages: string;
  readonly requests: string;
  readonly valuations: string;
}

// Normalization updates these counts in the same transaction as the messages and requests.
export const sampleArchive = Effect.fn("Telemetry.sampleArchive")(function* () {
  const db = yield* Db;
  const [totals] = yield* db.execute<Totals>(
    sql`select
      (select count(*) from model_requests r where not exists (
        select 1 from valuations v where v.request_id = r.id and v.active)) as unpriced,
      (select count(*) from valuations) as valuations,
      count(*) as conversations,
      coalesce(sum(message_count), 0) as messages,
      coalesce(sum(request_count), 0) as requests
    from conversations`,
    "objects",
  );
  if (totals !== undefined) {
    yield* Metric.update(unpricedRequests, Number(totals.unpriced));
    for (const table of ["conversations", "messages", "requests", "valuations"] as const)
      yield* Metric.update(Metric.withAttributes(archiveRows, { table }), Number(totals[table]));
  }
  const costs = yield* db.execute<{ provider: string; today: string; month: string }>(
    sql`select r.provider,
        coalesce(sum(v.cost_usd) filter (where r.requested_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'), 0) as today,
        coalesce(sum(v.cost_usd), 0) as month
      from model_requests r
      left join valuations v on v.request_id = r.id and v.active
      where r.requested_at >= date_trunc('month', now() at time zone 'UTC') at time zone 'UTC'
      group by r.provider`,
    "objects",
  );
  const costsByProvider = new Map(costs.map((cost) => [cost.provider, cost]));
  for (const provider of providerIds) {
    const cost = costsByProvider.get(provider);
    yield* Metric.update(
      Metric.withAttributes(costUsd, { provider, period: "day" }),
      Number(cost?.today ?? 0),
    );
    yield* Metric.update(
      Metric.withAttributes(costUsd, { provider, period: "month" }),
      Number(cost?.month ?? 0),
    );
  }
});

const repeatSample = <E, R>(sample: Effect.Effect<void, E, R>, every: Duration.Input) =>
  sample.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) => Effect.logWarning("metric sampling failed", failureSummary(cause)),
    ),
    Effect.repeat(Schedule.spaced(every)),
    Effect.forkScoped,
  );

// The gauges are sampled only when metrics are exported at all. The archive gauges read every request and
// valuation, which on a host short of memory comes from disk, so they run far less often than the queue.
export const GaugeSamplerLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const exporters = yield* Config.String("OTEL_METRICS_EXPORTER").pipe(Config.withDefault(""));
    if (!exporters.toLowerCase().includes("otlp")) return;
    yield* repeatSample(sampleQueue(), "1 minute");
    yield* repeatSample(sampleArchive(), "15 minutes");
  }),
);
