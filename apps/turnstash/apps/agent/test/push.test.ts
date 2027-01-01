import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { CurrentActor, ingestGroup, MachineAuth } from "@aqt/turnstash-api";
import {
  ConversationKey,
  type IngestResult,
  MachineId,
  RecordKey,
  sha256Hex,
  streamIdOf,
  type Tombstone,
  type WireRecord,
} from "@aqt/turnstash-core";
import { BunHttpServer } from "@effect/platform-bun";
import { Effect, Layer, Redacted } from "effect";
import { FetchHttpClient, type HttpClient, HttpRouter } from "effect/http";
import { HttpApi, HttpApiBuilder } from "effect/http-api";

import { apiClientFor, beginPush } from "../src/push.ts";
import { AgentState } from "../src/state.ts";
import { runCli, withDirectory } from "./support.ts";

const machineId = MachineId.make("d4aa4082-eaf3-4de6-acb0-23985c26d539");
const now = "2026-09-21T00:00:00.000Z";
const TestApi = HttpApi.make("test").add(ingestGroup).prefix("/api");

const MachineAuthLive = Layer.succeed(
  MachineAuth,
  MachineAuth.of({
    bearer: (httpEffect) =>
      Effect.provideService(httpEffect, CurrentActor, { kind: "machine", machineId }),
  }),
);

const makeServer = (
  tombstones: ReadonlyArray<Tombstone> = [
    {
      provider: "claude",
      conversationKey: ConversationKey.make("gone"),
      deletedAt: "2026-09-21T00:00:00.000Z",
    },
  ],
) => {
  const applied = new Map<string, IngestResult>();
  const received: Array<WireRecord> = [];
  const tombstoneQueries: Array<string | null> = [];
  const IngestLive = HttpApiBuilder.group(TestApi, "ingest", (handlers) =>
    handlers
      .handle("linkImages", () => Effect.succeed({ missing: [], unknown: [] }))
      .handle("pushImage", () => Effect.void)
      .handle("pushLimits", () => Effect.succeed({ accepted: 0 }))
      .handle("pushT3", () => Effect.succeed({ threads: 0, runs: 0 }))
      .handle("pushBatch", ({ payload }) =>
        Effect.sync(() => {
          const stored = applied.get(payload.batchId);
          if (stored) return stored;
          received.push(...payload.records);
          const result = {
            batchId: payload.batchId,
            accepted: payload.records.length,
            duplicates: 0,
            replaced: 0,
          };
          applied.set(payload.batchId, result);
          return result;
        }),
      )
      .handle("tombstones", ({ query }) =>
        Effect.sync(() => {
          tombstoneQueries.push(query.since ?? null);
          return tombstones;
        }),
      )
      .handle("repositories", () => Effect.succeed([]))
      .handle("pushCommits", ({ payload }) =>
        Effect.succeed({
          repositories: payload.repositories.length,
          commits: payload.commits.length,
        }),
      ),
  );
  const web = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(TestApi).pipe(
      Layer.provide(IngestLive),
      Layer.provide(MachineAuthLive),
      Layer.provide(BunHttpServer.layerHttpServices),
    ),
  );
  return {
    applied,
    received,
    get seenRecords(): Array<string> {
      return received.map((item) => item.recordKey);
    },
    tombstoneQueries,
    handler: web.handler,
    dispose: web.dispose,
  };
};

const source = {
  kind: "jsonl" as const,
  root: { path: "/a", label: "test" },
  relativePath: "s.jsonl",
};
const streamId = streamIdOf(source);
const record = (key: string) => ({
  provider: "claude" as const,
  streamId,
  recordKey: RecordKey.make(key),
  payload: key,
  contentHash: sha256Hex(key),
  observedAt: now,
  redactions: 0,
});

const fetchVia = (handler: (request: Request) => Promise<Response>) =>
  Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      handler(input instanceof Request ? input : new Request(String(input), init)),
    { preconnect: fetch.preconnect },
  );

const runPush = <A, E>(
  fetchImpl: typeof fetch,
  effect: Effect.Effect<A, E, AgentState.Service | HttpClient.HttpClient>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(AgentState.layer(":memory:")),
      Effect.provide(FetchHttpClient.layer),
      Effect.provide(Layer.succeed(FetchHttpClient.Fetch, fetchImpl)),
    ),
  );

const pushAs = (agentVersion: string) =>
  Effect.gen(function* () {
    const client = yield* apiClientFor("http://turnstash.test", Redacted.make("machine-token"));
    const upload = yield* beginPush(client, { machineId, agentVersion });
    return yield* upload.finish();
  });

const syncArgs = ["sync", "--provider", "codex"];
const writeRollout = async (directory: string, serverUrl: string) => {
  await Bun.write(
    join(directory, "config/config.json"),
    JSON.stringify({ serverUrl, machineId, machineName: "test", token: "machine-token" }),
  );
  const file = join(directory, ".codex/archived_sessions/rollout-test.jsonl");
  await Bun.write(
    file,
    '{"type":"session_meta","payload":{"id":"test"}}\n' +
      '{"type":"response_item","payload":{"text":"hello"}}\n'.repeat(1999) +
      '{"type":"response_item","payload":{"text":"before"}}\n',
  );
  return file;
};

test.each([false, true])("sync sends committed pages early only when opted in (%p)", (early) =>
  withDirectory(async (directory) => {
    const server = makeServer();
    let scanned: number | undefined;
    let sentAtDeletionCheck = 0;
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.url.endsWith("/batches") && scanned === undefined) {
          using db = new Database(join(directory, "state/agent.db"), { readonly: true });
          scanned = db.query<{ n: number }, []>("SELECT count(*) AS n FROM record_hashes").get()?.n;
        }
        if (request.url.endsWith("/tombstones")) sentAtDeletionCheck = server.seenRecords.length;
        return server.handler(request);
      },
    });
    try {
      await writeRollout(directory, listener.url.origin);
      const args = early ? [...syncArgs, "--push-during-scan"] : syncArgs;
      const result = await runCli(directory, args);
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(scanned).toBe(early ? 1000 : 2001);
      expect(server.tombstoneQueries).toEqual([null]);
      expect(sentAtDeletionCheck).toBe(2001);
      expect(result.stdout).toContain("Pushed 2,001 records in 5 batches");
      expect(result.stdout).toContain("Skipping 1 conversation deleted on the server");
    } finally {
      await listener.stop(true);
      await server.dispose();
    }
  }),
);

test("an edit read after an overlapping sync reaches the server with a newer timestamp", () =>
  withDirectory(async (directory) => {
    const server = makeServer();
    let firstBatch = true;
    let overlapExit: number | undefined;
    let file: string;
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const response = await server.handler(request);
        if (firstBatch && request.url.endsWith("/batches")) {
          firstBatch = false;
          // Hold the acknowledgement until a scheduled sync has read the last page.
          overlapExit = (await runCli(directory, syncArgs)).exitCode;
          const contents = await readFile(file, "utf8");
          await writeFile(file, contents.replace("before", "after!"));
        }
        return response;
      },
    });
    try {
      file = await writeRollout(directory, listener.url.origin);
      const early = await runCli(directory, [...syncArgs, "--push-during-scan"]);
      expect(overlapExit).toBe(0);
      expect(early.exitCode).toBe(0);
      const versions = server.received.filter(({ payload }) => /before|after!/.test(payload));
      expect(versions).toHaveLength(2);
      const [original, edit] = versions;
      expect(original!.payload).toContain("before");
      expect(edit!.payload).toContain("after!");
      expect(edit!.recordKey).toBe(original!.recordKey);
      expect(Date.parse(edit!.observedAt)).toBeGreaterThan(Date.parse(original!.observedAt));
    } finally {
      await listener.stop(true);
      await server.dispose();
    }
  }));

test("failed early pushes leave the whole scan queued for replay without its source", () =>
  withDirectory(async (directory) => {
    const server = makeServer();
    const unacknowledged = new Set<string>();
    let offline = true;
    const listener = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (!request.url.endsWith("/batches")) return server.handler(request);
        const digest = sha256Hex(await request.clone().text());
        const response = await server.handler(request);
        if (offline) {
          unacknowledged.add(digest);
          return new Response("Lost acknowledgement", { status: 409 });
        }
        unacknowledged.delete(digest);
        return response;
      },
    });
    try {
      const file = await writeRollout(directory, listener.url.origin);
      const first = await runCli(directory, [...syncArgs, "--push-during-scan"]);
      expect(first.exitCode).toBe(1);
      expect(first.stdout).toContain("Found 2,001 new records");
      expect(first.stderr).toContain("409");
      expect(server.tombstoneQueries).toEqual([]);
      expect(unacknowledged.size).toBeGreaterThan(0);
      expect(server.seenRecords.length).toBeLessThanOrEqual(1000);

      offline = false;
      await rename(file, `${file}.old`);
      const retry = await runCli(directory, syncArgs);
      expect(retry.exitCode).toBe(0);
      expect(retry.stdout).toContain("No new records");
      expect(retry.stdout).toContain("Pushed 2,001 records");
      expect(unacknowledged.size).toBe(0);
      expect(new Set(server.seenRecords).size).toBe(2001);
      expect(server.seenRecords).toHaveLength(2001);
      expect(server.tombstoneQueries).toEqual([null]);
    } finally {
      await listener.stop(true);
      await server.dispose();
    }
  }));

test("a batch whose ack is lost is retried with the same id and applied once", async () => {
  const server = makeServer();
  const image = "data:image/png;base64,c2NyZWVuc2hvdA==";
  const blob = Buffer.from(JSON.stringify({ images: [{ image_url: image }] })).toString("base64");
  let dropNextAck = true;
  const fetchImpl = fetchVia(async (request) => {
    if (request.url.endsWith("/api/ingest/batches")) {
      const body = await request.clone().text();
      expect(body).not.toContain("c2NyZWVuc2hvdA==");
      expect(body).not.toContain(blob);
    }
    const response = await server.handler(request);
    if (dropNextAck && request.url.endsWith("/api/ingest/batches")) {
      dropNextAck = false;
      throw new TypeError("connection reset");
    }
    return response;
  });
  const summary = await runPush(
    fetchImpl,
    Effect.gen(function* () {
      const state = yield* AgentState.Service;
      yield* state.commitScan(
        "claude",
        streamId,
        { byteOffset: 4 },
        [{ ...record("0"), payload: JSON.stringify({ image_url: image }) }],
        now,
      );
      yield* state.commitScan(
        "cursor",
        streamId,
        { byteOffset: 4 },
        [{ ...record("2"), provider: "cursor", payload: JSON.stringify({ value: blob }) }],
        now,
      );
      yield* state.claimBatch({ batchId: crypto.randomUUID(), machineId, agentVersion: "old" });
      const result = yield* pushAs("test");
      return {
        ...result,
        pending: yield* state.pendingCount(),
        tombstoned: (yield* state.tombstonedKeys("claude")).has("gone"),
      };
    }),
  );
  expect(summary).toEqual({
    batches: 1,
    accepted: 2,
    duplicates: 0,
    replaced: 0,
    refused: 0,
    requeued: 0,
    tombstones: 1,
    pending: 0,
    tombstoned: true,
  });
  expect(server.applied.size).toBe(1);
  expect(server.seenRecords).toEqual(["0", "2"]);
  await server.dispose();
});

test("large outboxes are pushed in concurrent batches and every record lands once", async () => {
  const server = makeServer();
  const fetchImpl = fetchVia(server.handler);
  const keys = Array.from({ length: 1200 }, (_, index) => String(index));
  const summary = await runPush(
    fetchImpl,
    Effect.gen(function* () {
      const state = yield* AgentState.Service;
      yield* state.commitScan("claude", streamId, { byteOffset: 4 }, keys.map(record), now);
      const result = yield* pushAs("test");
      return { ...result, pending: yield* state.pendingCount() };
    }),
  );
  expect(summary.batches).toBe(3);
  expect(summary.accepted).toBe(1200);
  expect(summary.pending).toBe(0);
  expect(server.seenRecords.toSorted()).toEqual(keys.toSorted());
  await server.dispose();
});

test("a batch the server refuses is split until the refused record is set aside", async () => {
  const server = makeServer();
  const fetchImpl = fetchVia(async (request) => {
    if ((await request.clone().text()).includes('"recordKey":"bad"'))
      return new Response("<html>too large</html>", { status: 413 });
    return server.handler(request);
  });
  const summary = await runPush(
    fetchImpl,
    Effect.gen(function* () {
      const state = yield* AgentState.Service;
      yield* state.commitScan(
        "claude",
        streamId,
        { byteOffset: 4 },
        ["a", "b", "bad", "c", "d"].map(record),
        now,
      );
      const result = yield* pushAs("test");
      return {
        accepted: result.accepted,
        refused: result.refused,
        pending: yield* state.pendingCount(),
        rejected: (yield* state.rejectedRecords()).map((row) => [
          String(row.recordKey),
          row.reason,
        ]),
      };
    }),
  );
  expect(summary).toEqual({ accepted: 4, refused: 1, pending: 0, rejected: [["bad", "refused"]] });
  expect(server.seenRecords.toSorted()).toEqual(["a", "b", "c", "d"]);
  await server.dispose();
});

test("a refused record stays parked for the version that refused it and is resent after an upgrade", async () => {
  const server = makeServer();
  let refuse = true;
  const fetchImpl = fetchVia(async (request) => {
    if (refuse && request.url.endsWith("/api/ingest/batches"))
      return new Response("<html>bad request</html>", { status: 400 });
    return server.handler(request);
  });
  const summary = await runPush(
    fetchImpl,
    Effect.gen(function* () {
      const state = yield* AgentState.Service;
      yield* state.commitScan("claude", streamId, { byteOffset: 4 }, [record("a")], now);
      const refused = yield* pushAs("1");
      refuse = false;
      const sameVersion = yield* pushAs("1");
      const parked = (yield* state.rejectedRecords()).length;
      const upgraded = yield* pushAs("2");
      return {
        refused: refused.refused,
        sameVersion: [sameVersion.requeued, sameVersion.accepted],
        parked,
        upgraded: [upgraded.requeued, upgraded.accepted],
        rejected: (yield* state.rejectedRecords()).length,
      };
    }),
  );
  expect(summary).toEqual({
    refused: 1,
    sameVersion: [0, 0],
    parked: 1,
    upgraded: [1, 1],
    rejected: 0,
  });
  expect(server.seenRecords).toEqual(["a"]);
  await server.dispose();
});

test("the tombstone cursor follows the server's newest deletion, not the agent clock", async () => {
  const newest = "2026-09-21T12:00:00.000Z";
  const server = makeServer([
    { provider: "claude", conversationKey: ConversationKey.make("late"), deletedAt: newest },
    {
      provider: "claude",
      conversationKey: ConversationKey.make("early"),
      deletedAt: "2026-09-20T08:00:00.000Z",
    },
  ]);
  const fetchImpl = fetchVia(server.handler);
  const cursor = await runPush(
    fetchImpl,
    Effect.gen(function* () {
      const state = yield* AgentState.Service;
      yield* pushAs("test");
      yield* pushAs("test");
      return yield* state.getMeta("tombstones_since");
    }),
  );
  expect(cursor).toBe(newest);
  expect(server.tombstoneQueries).toEqual([null, newest]);
  await server.dispose();
});

test("replayed tombstones count once while later deletions in the same millisecond are saved", async () => {
  const cursor = "2026-09-21T12:00:00.123Z";
  const tombstones: Array<Tombstone> = [
    { provider: "claude", conversationKey: ConversationKey.make("first"), deletedAt: cursor },
  ];
  const server = makeServer(tombstones);
  try {
    const result = await runPush(
      fetchVia(server.handler),
      Effect.gen(function* () {
        const state = yield* AgentState.Service;
        yield* state.setMeta("tombstones_since", cursor);
        const first = yield* pushAs("test");
        tombstones.push({
          provider: "claude",
          conversationKey: ConversationKey.make("second"),
          deletedAt: cursor,
        });
        const second = yield* pushAs("test");
        const replay = yield* pushAs("test");
        return {
          counts: [first.tombstones, second.tombstones, replay.tombstones],
          keys: [...(yield* state.tombstonedKeys("claude"))].toSorted(),
        };
      }),
    );
    expect(result).toEqual({ counts: [1, 1, 0], keys: ["first", "second"] });
    expect(server.tombstoneQueries).toEqual([cursor, cursor, cursor]);
  } finally {
    await server.dispose();
  }
});
