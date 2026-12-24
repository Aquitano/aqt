import type { Database } from "bun:sqlite";

import {
  type HostEnv,
  type MachineId,
  type ProviderId,
  providerIds,
  omitInlineImages,
  redact,
  T3Run,
  T3Thread,
  t3BatchLimits,
} from "@aqt/turnstash-core";
import { Array as Arr, DateTime, Duration, Effect, FileSystem, Option, Path, Schema } from "effect";

import type { ApiClient } from "./push.ts";
import { openSqlite, sqliteOperation } from "./sqlite.ts";
import { AgentState } from "./state.ts";

// Kept per database and provider selection, so pointing TURNSTASH_T3_STATE_DB at another database, or enabling a
// provider that was excluded, reads from the start.
const checkpointKeyOf = (file: string, providers: ReadonlyArray<ProviderId>) =>
  `t3_synced_until:${file}:${providers.toSorted().join(",")}`;

// T3 names its provider instances claudeAgent, codex and so on. One with no matching turnstash provider has no
// setting that could exclude it.
const providerOf = (t3Provider: string | null) =>
  providerIds.find((id) => t3Provider?.toLowerCase().startsWith(id) === true);

const selected =
  (providers: ReadonlyArray<ProviderId>) => (row: { readonly provider: string | null }) => {
    const provider = providerOf(row.provider);
    return provider === undefined || providers.includes(provider);
  };

// T3 writes a row's timestamps before it commits the row, so the next sync looks back past its own start.
const checkpointOverlap = Duration.minutes(10);

export const t3StateDb = (host: HostEnv, path: Path.Path) => {
  const override = host.env["TURNSTASH_T3_STATE_DB"]?.trim();
  return override === undefined || override === ""
    ? path.join(host.home, ".t3", "userdata", "statev2.sqlite")
    : path.resolve(override);
};

// An option that is not an object, which this agent does not know, is skipped instead of failing json_extract.
const optionValue = (source: string, ids: string) =>
  `SELECT json_extract(o.value, '$.value') FROM json_each(${source}, '$.modelSelection.options') o
   WHERE CASE WHEN o.type = 'object' THEN json_extract(o.value, '$.id') END IN (${ids}) LIMIT 1`;

// Claude marks fast mode as a boolean option and Codex as the priority service tier.
const modelSelection = (source: string) => `
  json_extract(${source}, '$.modelSelection.model') AS model,
  (${optionValue(source, "'effort', 'reasoningEffort'")}) AS effort,
  (SELECT CASE json_extract(o.value, '$.id') WHEN 'fastMode' THEN json_extract(o.value, '$.value') = 1
          ELSE json_extract(o.value, '$.value') = 'priority' END
   FROM json_each(${source}, '$.modelSelection.options') o
   WHERE CASE WHEN o.type = 'object' THEN json_extract(o.value, '$.id') END IN ('fastMode', 'serviceTier')
   LIMIT 1) AS fast`;

const threadsQuery = `
  SELECT t.thread_id AS id, t.title, p.title AS project, p.workspace_root AS projectRoot,
         t.default_provider AS provider,
         json_extract(t.payload_json, '$.createdBy') AS createdBy,
         json_extract(t.payload_json, '$.creationSource') AS creationSource,
         json_extract(t.payload_json, '$.lineage.parentThreadId') AS parentThreadId,
         json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship,
         ${modelSelection("t.payload_json")},
         json_extract(t.payload_json, '$.branch') AS branch,
         json_extract(t.payload_json, '$.worktreePath') AS worktreePath,
         (SELECT json_group_array(pr.url) FROM projection_thread_pull_requests pr
          WHERE pr.thread_id = t.thread_id AND pr.url IS NOT NULL) AS pullRequests,
         t.created_at AS createdAt, t.updated_at AS updatedAt, t.archived_at AS archivedAt, t.deleted_at AS deletedAt
  FROM orchestration_v2_projection_threads t
  LEFT JOIN projection_projects p ON p.project_id = t.project_id
  WHERE t.updated_at >= ?1 AND json_valid(t.payload_json)`;

// A run is resent until it completes, so its final status and duration replace the in-flight copy.
const runsQuery = `
  SELECT r.run_id AS id, r.thread_id AS threadId, r.ordinal, r.provider, r.status,
         ${modelSelection("r.payload_json")},
         r.requested_at AS requestedAt, json_extract(r.payload_json, '$.startedAt') AS startedAt,
         r.completed_at AS completedAt,
         (SELECT count(*) FROM orchestration_v2_projection_run_attempts a WHERE a.run_id = r.run_id) AS attempts,
         (SELECT CASE WHEN json_valid(a.payload_json) THEN json_extract(a.payload_json, '$.nativeThreadId') END FROM orchestration_v2_projection_run_attempts a
          WHERE a.run_id = r.run_id ORDER BY a.attempt_ordinal DESC LIMIT 1) AS nativeSessionId
  FROM orchestration_v2_projection_runs r
  WHERE (r.requested_at >= ?1 OR r.completed_at >= ?1 OR r.completed_at IS NULL) AND json_valid(r.payload_json)`;

const Flag = Schema.NullOr(Schema.BooleanFromBit);
const ThreadRow = Schema.Struct({
  ...T3Thread.fields,
  fast: Flag,
  pullRequests: Schema.fromJsonString(T3Thread.fields.pullRequests),
});
const RunRow = Schema.Struct({ ...T3Run.fields, fast: Flag });

const redacted = (value: string) => omitInlineImages(redact(value).text);
const redactedOrNull = (value: string | null) => (value === null ? null : redacted(value));

const threadOf = (row: typeof ThreadRow.Type): T3Thread => ({
  ...row,
  title: redactedOrNull(row.title),
  project: redactedOrNull(row.project),
  projectRoot: redactedOrNull(row.projectRoot),
  branch: redactedOrNull(row.branch),
  worktreePath: redactedOrNull(row.worktreePath),
  pullRequests: row.pullRequests.map(redacted),
});

// A row T3 wrote in a shape this agent does not know, or one the server would refuse, such as a title with a
// NUL in it, is skipped, so one odd thread cannot hold back the rest.
const decodeEach = <S extends Schema.Decoder<unknown>>(schema: S, rows: ReadonlyArray<unknown>) => {
  const decode = Schema.decodeUnknownOption(schema);
  return rows.flatMap((row) => Option.toArray(decode(row)));
};

export const readT3 = (
  db: Database,
  path: string,
  since: string,
  providers: ReadonlyArray<ProviderId>,
) =>
  sqliteOperation("readT3", path, () => ({
    threads: decodeEach(ThreadRow, db.query(threadsQuery).all(since))
      .filter(selected(providers))
      .map(threadOf),
    runs: decodeEach(RunRow, db.query(runsQuery).all(since)).filter(selected(providers)),
  }));

export interface T3SyncSummary {
  readonly found: boolean;
  readonly threads: number;
  readonly runs: number;
  readonly error: string | null;
}

// T3's tables are its own and change with its releases, so a failure here is reported without failing the
// transcript sync.
export const syncT3 = (
  client: ApiClient,
  machineId: MachineId,
  host: HostEnv,
  providers: ReadonlyArray<ProviderId>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* AgentState.Service;
    const file = t3StateDb(host, path);
    if (!(yield* fs.exists(file))) return { found: false, threads: 0, runs: 0, error: null };
    const startedAt = yield* DateTime.now;
    const checkpointKey = checkpointKeyOf(file, providers);
    const since = (yield* state.getMeta(checkpointKey)) ?? "";
    const { threads, runs } = yield* Effect.scoped(
      Effect.flatMap(openSqlite(file, { readonly: true }), (db) =>
        readT3(db, file, since, providers),
      ),
    );
    const threadBatches = Arr.chunksOf(threads, t3BatchLimits.maxRows);
    const runBatches = Arr.chunksOf(runs, t3BatchLimits.maxRows);
    for (let index = 0; index < Math.max(threadBatches.length, runBatches.length); index++) {
      yield* client.ingest.pushT3({
        payload: { machineId, threads: threadBatches[index] ?? [], runs: runBatches[index] ?? [] },
      });
    }
    yield* state.setMeta(
      checkpointKey,
      DateTime.formatIso(DateTime.subtractDuration(startedAt, checkpointOverlap)),
    );
    return { found: true, threads: threads.length, runs: runs.length, error: null };
  }).pipe(
    Effect.catch((error): Effect.Effect<T3SyncSummary> =>
      Effect.succeed({ found: true, threads: 0, runs: 0, error: error.message }),
    ),
    Effect.withSpan("T3.sync"),
  );
