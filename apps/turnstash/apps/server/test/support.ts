import { test } from "bun:test";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  emptyUsage,
  MachineId,
  type Normalizer,
  type ProviderId,
  RecordKey,
  sha256Hex,
  StreamId,
  type WireRecord,
} from "@aqt/turnstash-core";
import { bundledEntries, catalogVersion } from "@aqt/turnstash-pricing";
import { normalizers } from "@aqt/turnstash-providers";
import { BunHttpServer } from "@effect/platform-bun";
import { getTableName, is, type SQL, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { Clock, ConfigProvider, Effect, Layer, Schedule, Schema, type Scope } from "effect";
import { HttpClient, HttpClientResponse, HttpRouter } from "effect/http";

import { AuthLive } from "../src/auth.ts";
import { ServerConfig, ServerConfigLive } from "../src/config.ts";
import { Db, DbLive, PgLive, runMigrations } from "../src/db/client.ts";
import { failureSummary } from "../src/db/errors.ts";
import * as schema from "../src/db/schema.ts";
import { ApiLive } from "../src/http.ts";
import { applyBatch } from "../src/ingest.ts";
import { Normalizers, normalizersLayer } from "../src/registry.ts";
import { ensureBundledCatalog } from "../src/valuation.ts";
import { workOnce } from "../src/worker.ts";

export const testDatabaseUrl =
  process.env["TEST_DATABASE_URL"] ??
  "postgres://turnstash:turnstash@localhost:5434/turnstash_test";

export const filesDir = join(tmpdir(), `turnstash-test-files-${process.pid}`);

const ConfigTest = ServerConfigLive.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        DATABASE_URL: testDatabaseUrl,
        ADMIN_TOKEN: "admin-secret",
        PORT: "0",
        WORKER_INTERVAL_MS: "50",
        NORMALIZE_SETTLE_MS: "0",
        FILES_DIR: filesDir,
      }),
    ),
  ),
);

type Overrides = Partial<Record<keyof typeof normalizers, Normalizer>>;

const TestLayer = (overrides: Overrides = {}) =>
  Layer.mergeAll(DbLive, normalizersLayer({ ...normalizers, ...overrides })).pipe(
    Layer.provideMerge(PgLive),
    Layer.provideMerge(ConfigTest),
  );

export type TestServices = Db | Normalizers | ServerConfig;

export const tables = Object.values(schema)
  .filter((value) => is(value, PgTable))
  .map((table) => `"${getTableName(table)}"`);

export const resetDatabase = Effect.gen(function* () {
  if (!decodeURIComponent(new URL(testDatabaseUrl).pathname).endsWith("_test")) {
    return yield* Effect.die(
      "TEST_DATABASE_URL must name a database ending in _test; tests truncate its tables",
    );
  }
  yield* runMigrations();
  const db = yield* Db;
  // pg_search merges its index segments in the background and can deadlock with the TRUNCATE.
  yield* db.execute(sql.raw(`TRUNCATE ${tables.join(", ")} CASCADE`)).pipe(
    Effect.retry({
      schedule: Schedule.exponential("100 millis").pipe(Schedule.jittered),
      times: 3,
      while: (error) => failureSummary(error).sqlState === "40P01",
    }),
  );
  yield* ensureBundledCatalog();
  yield* Effect.promise(() => rm(filesDir, { recursive: true, force: true }));
});

/** Runs an effect against an empty, migrated database. */
export const withEmptyDatabase = <A, E>(
  effect: Effect.Effect<A, E, TestServices | Scope.Scope>,
  overrides?: Overrides,
) =>
  Effect.runPromise(
    Effect.andThen(resetDatabase, Effect.scoped(effect)).pipe(Effect.provide(TestLayer(overrides))),
  );

/** A test whose body runs as an Effect against an empty, migrated database. */
export const dbTest = (
  name: string,
  body: () => Generator<Effect.Effect<unknown, unknown, TestServices | Scope.Scope>, void, never>,
  { overrides, timeout = 30_000 }: { overrides?: Overrides; timeout?: number } = {},
) => test(name, () => withEmptyDatabase(Effect.gen(body), overrides), timeout);

export const machineA = MachineId.make("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
export const machineB = MachineId.make("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");

export const insertMachines = Effect.flatMap(Db, (db) =>
  db
    .insert(schema.machines)
    .values([
      { id: machineA, name: "a", os: "darwin", arch: "arm64", tokenHash: sha256Hex("token-a") },
      { id: machineB, name: "b", os: "linux", arch: "x64", tokenHash: sha256Hex("token-b") },
    ])
    .onConflictDoNothing(),
);

export const wireRecord = (
  provider: WireRecord["provider"],
  streamId: string,
  recordKey: string,
  payload: string,
  observedAt = "2026-09-21T10:00:00.000Z",
): WireRecord => ({
  provider,
  streamId: StreamId.make(streamId),
  recordKey: RecordKey.make(recordKey),
  contentHash: sha256Hex(payload),
  payload,
  observedAt,
  redactions: 0,
});

/** The record with another payload, as an agent resends one that changed. */
export const edited = (record: WireRecord, payload: string): WireRecord => ({
  ...record,
  payload,
  contentHash: sha256Hex(payload),
});

/** The lines of a provider fixture, keyed by their byte offset as the agent keys them. */
export const jsonlRecords = (provider: WireRecord["provider"], path: string, streamId: string) => {
  const fixture = new URL(`../../../packages/providers/test/fixtures/${path}`, import.meta.url);
  let offset = 0;
  return readFileSync(fixture, "utf8")
    .split("\n")
    .flatMap((line) => {
      const recordKey = String(offset);
      offset += Buffer.byteLength(line) + 1;
      return line.trim() === "" ? [] : [wireRecord(provider, streamId, recordKey, line)];
    });
};

export const claudeKey = "11111111-1111-4111-8111-111111111111";
export const claudeRecords = () =>
  jsonlRecords(
    "claude",
    `claude/config/projects/example-slug/${claudeKey}.jsonl`,
    "fixture/jsonl/projects/example-slug/session.jsonl",
  );

export const ingest = (
  records: ReadonlyArray<WireRecord>,
  machineId = machineA,
  batchId: string = crypto.randomUUID(),
) =>
  Effect.andThen(
    insertMachines,
    applyBatch(machineId, { batchId, machineId, agentVersion: "test", records }),
  );

/** Archives, normalizes and prices the Claude fixture session. */
export const archiveClaude = Effect.suspend(() =>
  Effect.andThen(ingest(claudeRecords()), workOnce()),
);

export const rowCount = (table: PgTable, where?: SQL) =>
  Effect.flatMap(Db, (db) => db.$count(table, where));

/** The conversation of a test that archives only one. */
export const theConversation = Effect.flatMap(Db, (db) =>
  Effect.map(db.select().from(schema.conversations).limit(1), ([row]) => row!),
);

const at = new Date("2026-09-21T10:00:00Z");

export const insertConversations = Effect.fn("test.insertConversations")(function* (
  ...rows: ReadonlyArray<Partial<typeof schema.conversations.$inferInsert>>
) {
  const db = yield* Db;
  const values = rows.map((row) => {
    const id = row.id ?? crypto.randomUUID();
    return {
      id,
      provider: "claude" as const,
      conversationKey: id,
      startedAt: at,
      endedAt: at,
      parserVersion: 1,
      ...row,
    };
  });
  yield* db.insert(schema.conversations).values(values);
  return values.map(({ id }) => id);
});

export const insertConversation = (row: Partial<typeof schema.conversations.$inferInsert> = {}) =>
  Effect.map(insertConversations(row), ([id = ""]) => id);

export const insertMessages = (
  conversationId: string,
  rows: ReadonlyArray<
    Partial<Omit<typeof schema.messages.$inferInsert, "parts">> & {
      /** A text part without its own text is the whole text of the message. */
      readonly parts?: ReadonlyArray<schema.StoredPart | { readonly type: "text" }>;
    }
  >,
) =>
  Effect.flatMap(Db, (db) =>
    db.insert(schema.messages).values(
      rows.map(({ parts = [], ...row }, seq) => ({
        conversationId,
        messageKey: `message-${seq}`,
        seq,
        role: "assistant" as const,
        createdAt: at,
        text: "",
        ...row,
        parts: parts.map((part) =>
          part.type === "text" && !("text" in part) ? { ...part, text: row.text ?? "" } : part,
        ),
      })),
    ),
  );

export const insertTools = (
  conversationId: string,
  rows: ReadonlyArray<Partial<typeof schema.toolExecutions.$inferInsert>>,
) =>
  Effect.flatMap(Db, (db) =>
    db.insert(schema.toolExecutions).values(
      rows.map((row, index) => ({
        conversationId,
        toolKey: `tool-${index}`,
        name: "shell",
        status: "ok" as const,
        ...row,
      })),
    ),
  );

export interface SeededRequest extends Partial<typeof schema.modelRequests.$inferInsert> {
  readonly costUsd?: number;
  readonly cacheWriteUsd?: number;
}

/** Stores requests, and a valuation for each one that names its cost. */
export const insertRequests = Effect.fn("test.insertRequests")(function* (
  conversationId: string,
  rows: ReadonlyArray<SeededRequest>,
) {
  const db = yield* Db;
  const seeded = rows.map(({ costUsd, cacheWriteUsd, ...row }) => {
    const id = crypto.randomUUID();
    const request = {
      ...emptyUsage,
      id,
      conversationId,
      provider: "claude" as const,
      requestKey: id,
      modelRaw: "claude-sonnet-4-5",
      modelId: "claude-sonnet-4-5",
      requestedAt: at,
      usageBasis: "reported" as const,
      ...row,
    };
    const valuation = {
      requestId: id,
      catalogVersion: catalogVersion(bundledEntries),
      costUsd: costUsd?.toFixed(10) ?? null,
      cacheWriteUsd: cacheWriteUsd?.toFixed(10) ?? null,
    };
    return { request, valuations: costUsd === undefined ? [] : [valuation] };
  });
  yield* db.insert(schema.modelRequests).values(seeded.map(({ request }) => request));
  const priced = seeded.flatMap((row) => row.valuations);
  if (priced.length > 0) yield* db.insert(schema.valuations).values(priced);
});

/** Quota readings, with their times in minutes from the time this returns. */
export const insertSamples = (
  provider: ProviderId,
  windowMinutes: number,
  rows: ReadonlyArray<readonly [observed: number, resets: number, usedPercent: number]>,
) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const now = yield* Clock.currentTimeMillis;
    yield* db.insert(schema.limitSamples).values(
      rows.map(([observed, resets, usedPercent]) => ({
        provider,
        windowMinutes,
        observedAt: new Date(now + observed * 60_000),
        resetsAt: new Date(now + resets * 60_000),
        usedPercent,
      })),
    );
    return now;
  });

/** An HTTP client whose every request gets this body. */
export const upstreamReturning = (body: string) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body))),
    ),
  );

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
export const jsonBody = (response: Response) =>
  Effect.flatMap(
    Effect.promise(() => response.text()),
    decodeJson,
  );

/** Sends JSON requests to the API as the services of the running test see it. */
export const apiClient = Effect.fn("test.apiClient")(function* (
  upstream: Layer.Layer<HttpClient.HttpClient> = upstreamReturning(""),
) {
  const services = yield* Effect.context<TestServices>();
  const api = ApiLive.pipe(
    Layer.provide(AuthLive),
    Layer.provideMerge(Layer.succeedContext(services)),
    Layer.provideMerge(upstream),
    Layer.provide(BunHttpServer.layerHttpServices),
  );
  const web = HttpRouter.toWebHandler(api, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
  const request = (method: string, path: string, body?: unknown, token = "admin-secret") =>
    Effect.promise(() =>
      web.handler(
        new Request(`http://turnstash.test/api${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    );
  return Object.assign(request, { handler: web.handler });
});
