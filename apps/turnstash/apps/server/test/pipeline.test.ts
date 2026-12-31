import { expect } from "bun:test";

import { type MessagePage, Unauthorized } from "@aqt/turnstash-api";
import {
  EnrollResponse,
  type Normalizer,
  type NormalizedRequest,
  RecordKey,
  StreamId,
} from "@aqt/turnstash-core";
import { bundledEntries, catalogVersion, pricingVersion } from "@aqt/turnstash-pricing";
import { claudeNormalizer } from "@aqt/turnstash-providers";
import { and, eq, isNotNull, sql, sum } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";

import { computeAnalysis } from "../src/analysis.ts";
import { ServerConfig } from "../src/config.ts";
import {
  conversationSummaries,
  deleteConversation,
  getConversation,
  getMessages,
  getRequest,
  listConversations,
} from "../src/conversations.ts";
import { Db } from "../src/db/client.ts";
import {
  conversationMachines,
  conversationTurns,
  conversations,
  dirtyConversations,
  messageBuckets,
  messages,
  modelRequests,
  pricingCatalogs,
  sourceRecords,
  tombstones,
  toolExecutions,
  usageBuckets,
  valuations,
} from "../src/db/schema.ts";
import {
  applyCommitBatch,
  commitsForConversation,
  commitsForProject,
  relinkConversations,
  repositoryTasks,
} from "../src/git.ts";
import { markDirty, tombstonesSince } from "../src/ingest.ts";
import { normalizeConversation, normalizeDirty, queueStale } from "../src/normalize.ts";
import { reprocessArchive } from "../src/reprocess.ts";
import { search } from "../src/search.ts";
import { computeStats, machineSummaries, projectDetail, projectRows } from "../src/stats.ts";
import { refreshUsage } from "../src/usage.ts";
import {
  activateCatalog,
  deleteRule,
  refreshPricing,
  upsertRule,
  valuePending,
} from "../src/valuation.ts";
import { workOnce } from "../src/worker.ts";
import {
  apiClient,
  archiveClaude,
  claudeKey,
  claudeRecords,
  dbTest,
  edited,
  ingest,
  insertConversation,
  insertConversations,
  insertMachines,
  insertMessages,
  insertRequests,
  jsonBody,
  machineA,
  machineB,
  rowCount,
  theConversation,
  upstreamReturning,
  wireRecord,
} from "./support.ts";

const counts = Effect.gen(function* () {
  return {
    conversations: yield* rowCount(conversations),
    messages: yield* rowCount(messages),
    requests: yield* rowCount(modelRequests),
    costUsd: (yield* computeStats({})).overall.costUsd,
  };
});

const regroupedRequests = rowCount(modelRequests, eq(modelRequests.modelId, "grouped-elsewhere"));
// Fixture records that name no conversation, which a tombstone therefore cannot match.
const keylessRecords = claudeRecords().filter((record) =>
  Option.isNone(claudeNormalizer.conversationKeyOf(record.streamId, record.payload)),
).length;

const repricedOpus = [1e-5, 5e-5, 1.25e-5, 1e-6, 2];

const insertRepricedCatalog = (opusRate: ReadonlyArray<number> = repricedOpus) =>
  Effect.gen(function* () {
    const db = yield* Db;
    const entries = {
      primary: { ...bundledEntries.primary, "claude-opus-5": opusRate },
      fallback: bundledEntries.fallback,
    };
    const version = catalogVersion(entries);
    yield* db.insert(pricingCatalogs).values({ version, source: "test", entries, active: false });
    return version;
  });

dbTest("conversation lists preserve pagination order and group machine links", function* () {
  yield* insertMachines;
  const db = yield* Db;
  const [older = "", newer = "", newest = ""] = yield* insertConversations(
    ...[21, 22, 23].map((day) => ({
      startedAt: new Date(`2026-09-${day}T10:00:00Z`),
      endedAt: new Date(`2026-09-${day}T11:00:00Z`),
    })),
  );
  yield* db.insert(conversationMachines).values([
    { conversationId: older, machineId: machineA },
    { conversationId: newest, machineId: machineB },
    { conversationId: older, machineId: machineB },
  ]);
  const summaries = yield* conversationSummaries([older, newer, newest, crypto.randomUUID()]);
  expect(Object.fromEntries(summaries.map((row) => [row.id, row.machineIds.toSorted()]))).toEqual({
    [older]: [machineA, machineB],
    [newer]: [],
    [newest]: [machineB],
  });
  const first = yield* listConversations({ limit: 2 });
  expect(first.items.map((row) => row.id)).toEqual([newest, newer]);
  const second = yield* listConversations({ limit: 2, cursor: first.nextCursor ?? "missing" });
  expect(second.items.map((row) => row.id)).toEqual([older]);
  expect(second.nextCursor).toBeNull();
});

dbTest("conversation search matches % and _ in the query literally", function* () {
  yield* insertConversations(
    ...["50% off", "500 off", "snake_case", "snakeXcase"].map((title) => ({ title })),
  );
  const titles = (q: string) =>
    listConversations({ q }).pipe(Effect.map((page) => page.items.map((row) => row.title)));
  expect(yield* titles("50%")).toEqual(["50% off"]);
  expect(yield* titles("e_c")).toEqual(["snake_case"]);
});

dbTest(
  "message pages group multiple requests, and the conversation lists the requests no message holds",
  function* () {
    const id = yield* insertConversation();
    yield* insertMessages(
      id,
      ["first", "empty", "last"].map((messageKey) => ({ messageKey })),
    );
    yield* insertRequests(
      id,
      ["first", "last", "first", null, "missing"].map((messageKey, index) => ({
        messageKey,
        requestKey: `request-${index}`,
      })),
    );
    const shown = (page: MessagePage) =>
      page.items.map((row) => [row.messageKey, row.requests.map((r) => r.requestKey).toSorted()]);
    const page = yield* getMessages(id, undefined, 2);
    expect(shown(page)).toEqual([
      ["first", ["request-0", "request-2"]],
      ["empty", []],
    ]);
    expect(page.nextCursor).toBe("1");
    const next = yield* getMessages(id, "1", 2);
    expect(shown(next)).toEqual([["last", ["request-1"]]]);
    expect(next.nextCursor).toBeNull();
    const detail = yield* getConversation(id);
    expect(detail.requestsWithoutMessage.map((row) => row.requestKey)).toEqual([
      "request-3",
      "request-4",
    ]);
    expect(detail.requestsWithoutMessageTotal).toBe(2);
  },
);

dbTest("a record that strip cut never replaces the full one", function* () {
  const full = wireRecord(
    "claude",
    "s/jsonl/a.jsonl",
    "0",
    '{"type":"user","sessionId":"s","n":"full"}',
  );
  yield* insertMachines;
  yield* ingest([full]);
  const cut = edited(full, '{"type":"user","sessionId":"s","n":"","strippedBytes":43}');
  expect(yield* ingest([cut])).toMatchObject({ accepted: 0, duplicates: 1, replaced: 0 });
  const [row] = yield* (yield* Db).select().from(sourceRecords);
  expect(row?.payload).toBe(full.payload);
});

dbTest(
  "ingesting the same session twice, from two machines, or with a retried batch changes nothing",
  function* () {
    const records = claudeRecords();
    const batchId = crypto.randomUUID();
    const first = yield* ingest(records, machineA, batchId);
    expect(first.accepted).toBe(records.length);
    yield* workOnce();
    const baseline = yield* counts;
    expect(baseline.conversations).toBe(1);
    expect(baseline.requests).toBeGreaterThan(0);
    expect(baseline.costUsd).toBeGreaterThan(0);

    expect(yield* ingest(records, machineA, batchId)).toEqual(first);
    const again = yield* ingest(records);
    expect(again).toMatchObject({ accepted: 0, duplicates: records.length, replaced: 0 });
    expect((yield* ingest(records, machineB)).accepted).toBe(records.length);
    yield* workOnce();
    expect(yield* counts).toEqual(baseline);
    const stats = yield* computeStats({});
    expect(stats.byMachine.map((machine) => machine.conversations)).toEqual([1, 1]);
  },
);

dbTest(
  "a conversation still receiving batches is normalized once it settles, not after every batch",
  function* () {
    const config = yield* ServerConfig;
    yield* ingest(claudeRecords()).pipe(
      Effect.provideService(ServerConfig, { ...config, normalizeSettleMillis: 60_000 }),
    );
    expect(yield* workOnce()).toMatchObject({ normalized: 0 });
    expect((yield* counts).conversations).toBe(0);
  },
);

dbTest("tool output is stored on its execution and not repeated in the result part", function* () {
  yield* archiveClaude;
  const db = yield* Db;
  const executions = new Map(
    (yield* db.select().from(toolExecutions)).map((tool) => [tool.toolKey, tool.output]),
  );
  const results = (yield* db.select({ parts: messages.parts }).from(messages)).flatMap((row) =>
    row.parts.flatMap((part) => (part.type === "tool_result" ? [part] : [])),
  );
  const withExecution = results.filter((part) => (executions.get(part.toolKey) ?? null) !== null);
  expect(withExecution.length).toBeGreaterThan(0);
  expect(withExecution.map((part) => part.output)).toEqual(withExecution.map(() => null));
  const texts = (yield* db.select({ text: messages.text }).from(messages)).map((row) => row.text);
  const outputs = withExecution.map((part) => executions.get(part.toolKey) ?? "");
  expect(outputs.filter((output) => texts.some((text) => text.includes(output)))).toEqual([]);
});

dbTest(
  "search finds a message by a path segment in the input of a tool call it made",
  function* () {
    yield* archiveClaude;
    const db = yield* Db;
    const [read] = yield* db
      .select({ messageKey: toolExecutions.messageKey })
      .from(toolExecutions)
      .where(eq(toolExecutions.name, "Read"));
    const hits = (yield* search({ q: "index" })).hits;
    expect(hits.map((hit) => hit.messageKey)).toContain(read?.messageKey ?? "missing");
  },
);

dbTest(
  "a message page with a tool result carries its execution when the call is on another page",
  function* () {
    yield* archiveClaude;
    const db = yield* Db;
    const rows = yield* db
      .select({
        conversationId: messages.conversationId,
        seq: messages.seq,
        parts: messages.parts,
      })
      .from(messages);
    const [result] = rows.flatMap(({ conversationId, seq, parts }) =>
      parts.flatMap((part) =>
        part.type === "tool_result" ? [{ conversationId, seq, toolKey: part.toolKey }] : [],
      ),
    );
    if (result === undefined) throw new Error("the fixture holds no tool result");
    const page = yield* getMessages(result.conversationId, String(result.seq - 1), 1);
    const tool = page.toolExecutions.find((candidate) => candidate.toolKey === result.toolKey);
    expect(page.items.map((message) => message.seq)).toEqual([result.seq]);
    expect(tool?.messageKey).not.toBe(page.items[0]?.messageKey);
    expect(typeof tool?.output).toBe("string");
  },
);

dbTest(
  "NUL characters in a raw record or a conversation title are stored as replacement characters",
  function* () {
    const records = claudeRecords().map((record) =>
      edited(
        record,
        record.payload.replace(
          '"aiTitle":"Summarize the entry point"',
          String.raw`"aiTitle":"Summarize\u0000 the entry point"`,
        ),
      ),
    );
    const raw = edited(records[0]!, "binary tool output \u0000 that is not JSON");
    const result = yield* ingest([...records, { ...raw, recordKey: RecordKey.make("raw-nul") }]);
    expect(result.accepted).toBe(records.length + 1);
    const db = yield* Db;
    const [stored] = yield* db
      .select({ payload: sourceRecords.payload })
      .from(sourceRecords)
      .where(eq(sourceRecords.recordKey, "raw-nul"));
    expect(stored?.payload).toBe("binary tool output \ufffd that is not JSON");
    yield* workOnce();
    const [conversation] = yield* db.select({ title: conversations.title }).from(conversations);
    expect(conversation?.title).toBe("Summarize\ufffd the entry point");
  },
);

dbTest(
  "top conversations show their cost inside the period, and projectless ones open as unknown",
  function* () {
    yield* archiveClaude;
    const db = yield* Db;
    const requests = yield* db
      .select({ requestedAt: modelRequests.requestedAt })
      .from(modelRequests)
      .orderBy(modelRequests.requestedAt);
    const from = requests.at(-1)?.requestedAt.toISOString();
    expect(requests.length).toBeGreaterThan(1);
    const lifetime = yield* computeStats({});
    const window = yield* computeStats(from === undefined ? {} : { from });
    expect(window.overall.costUsd).toBeLessThan(lifetime.overall.costUsd);
    expect(window.topConversations.map((row) => row.costUsd)).toEqual([window.overall.costUsd]);

    yield* db.update(conversations).set({ projectKey: null, projectPath: null });
    const unknown = yield* projectDetail("unknown", {});
    expect(unknown.stats.overall.costUsd).toBe(lifetime.overall.costUsd);
    expect(unknown.stats.topConversations).toHaveLength(1);
  },
);

dbTest("a project without requests in the period still opens, with zero cost", function* () {
  yield* archiveClaude;
  const detail = yield* projectDetail("project", { from: "2020-01-01", to: "2020-01-31" });
  expect(detail.projectPath).toBe("/home/dev/project");
  expect(detail.stats.overall).toMatchObject({ requests: 0, costUsd: 0 });
});

dbTest("a changed record re-normalizes the conversation", function* () {
  yield* archiveClaude;
  const before = yield* counts;
  const original = claudeRecords().find(({ payload }) => payload.includes('"output_tokens":137'));
  const payload = original!.payload.replace('"output_tokens":137', '"output_tokens":1137');
  const result = yield* ingest([edited(original!, payload)]);
  expect(result).toMatchObject({ accepted: 0, duplicates: 0, replaced: 1 });
  yield* workOnce();
  const after = yield* counts;
  expect(after.requests).toBe(before.requests);
  expect(after.costUsd).toBeGreaterThan(before.costUsd);
});

dbTest("a new catalog keeps the valuations of models it does not reprice", function* () {
  const db = yield* Db;
  yield* archiveClaude;
  const baseline = yield* counts;
  const version = yield* insertRepricedCatalog();
  yield* activateCatalog(version);
  expect(yield* counts).toEqual(baseline);
  const requests = yield* db.select({ modelRaw: modelRequests.modelRaw }).from(modelRequests);
  const opus = requests.filter((request) => request.modelRaw === "claude-opus-5").length;
  expect(opus).toBeGreaterThan(0);
  expect(requests.length).toBeGreaterThan(opus);
  expect((yield* workOnce()).valued).toBe(opus);
  expect((yield* counts).costUsd).toBeGreaterThan(baseline.costUsd);
  const live = and(eq(valuations.catalogVersion, version), eq(valuations.active, true));
  expect(yield* rowCount(valuations, live)).toBe(requests.length);
  expect(yield* rowCount(valuations)).toBe(requests.length);
});

dbTest(
  "valuations written by an older pricing version are repriced and never carried over",
  function* () {
    const db = yield* Db;
    yield* archiveClaude;
    const baseline = yield* counts;
    const outdated = { costUsd: "999", pricingVersion: pricingVersion - 1 };
    yield* db.update(valuations).set(outdated);
    expect((yield* workOnce()).valued).toBe(baseline.requests);
    expect(yield* counts).toEqual(baseline);

    yield* db.update(valuations).set(outdated);
    const version = yield* insertRepricedCatalog();
    yield* activateCatalog(version);
    yield* valuePending(1);
    const carried = yield* rowCount(
      valuations,
      and(eq(valuations.catalogVersion, version), eq(valuations.costUsd, "999")),
    );
    expect(carried).toBe(0);
  },
);

dbTest("revaluing an unchanged catalog recalculates its costs", function* () {
  const db = yield* Db;
  yield* archiveClaude;
  const baseline = yield* counts;
  yield* db.update(valuations).set({ costUsd: "999" });
  yield* refreshUsage();
  yield* activateCatalog(catalogVersion(bundledEntries));
  expect((yield* counts).costUsd).toBe(999 * baseline.requests);
  expect((yield* workOnce()).valued).toBe(baseline.requests);
  expect(yield* counts).toEqual(baseline);
  expect((yield* workOnce()).valued).toBe(0);
});

dbTest("usage buckets follow normalization, pricing, a catalog swap and deletion", function* () {
  const db = yield* Db;
  yield* ingest(claudeRecords());
  yield* normalizeDirty(20);
  const { requests, messages: messageCount } = yield* counts;
  expect((yield* computeStats({})).overall).toMatchObject({
    requests,
    messages: messageCount,
    unpricedRequests: requests,
    costUsd: 0,
  });

  yield* valuePending(100);
  const priced = yield* computeStats({});
  expect(priced.overall.unpricedRequests).toBe(0);
  expect(priced.overall.costUsd).toBeGreaterThan(0);
  expect(priced.byModel.map((row) => row.modelId)).toContain("claude-opus-5");

  yield* upsertRule("claude-opus-5", { kind: "alias", target: "claude-sonnet-4-5" });
  expect((yield* computeStats({})).byModel).toEqual(priced.byModel);
  yield* workOnce();
  const { overall, byModel, byProject, byMachine } = yield* computeStats({});
  const [active] = yield* db
    .select({ cost: sum(valuations.costUsd) })
    .from(valuations)
    .where(eq(valuations.active, true));
  expect(overall.costUsd).toBe(Number(active?.cost));
  expect(byModel.map((row) => row.modelId)).not.toContain("claude-opus-5");
  expect(yield* projectRows({})).toEqual(byProject);
  expect(yield* machineSummaries({})).toEqual(byMachine);

  const [conversation] = yield* db.select({ id: conversations.id }).from(conversations);
  yield* deleteConversation(conversation?.id ?? "");
  expect(yield* db.select().from(usageBuckets)).toHaveLength(0);
  expect(yield* db.select().from(messageBuckets)).toHaveLength(0);
});

dbTest("each pricing batch rebuilds only the usage buckets around its requests", function* () {
  const db = yield* Db;
  const id = yield* insertConversation();
  // The first batch of two ends inside the first bucket. The rows are stored out of order, and every
  // request moves from the group "outdated" to its model when it is priced.
  const times = ["09:50:00", "09:01:00", "09:35:00", "09:14:59.999", "09:20:00", "09:02:00"];
  yield* insertRequests(
    id,
    times.map((time) => ({
      modelId: "outdated",
      requestedAt: new Date(`2026-05-01T${time}Z`),
      inputTokens: 1000,
    })),
  );
  yield* refreshUsage();

  const buckets = db
    .select()
    .from(usageBuckets)
    .orderBy(usageBuckets.bucketStart, usageBuckets.modelId);
  const versions = db
    .select({ start: usageBuckets.bucketStart, version: sql<string>`${usageBuckets}.xmin::text` })
    .from(usageBuckets);
  const priceBatch = Effect.gen(function* () {
    const before = new Set((yield* versions).map((row) => row.version));
    expect(yield* valuePending(2)).toBe(2);
    const rebuilt = (yield* versions).filter((row) => !before.has(row.version));
    const incremental = yield* buckets;
    yield* refreshUsage();
    expect(incremental).toEqual(yield* buckets);
    return [...new Set(rebuilt.map((row) => row.start.toISOString().slice(11, 16)))].sort();
  });

  expect(yield* priceBatch).toEqual(["09:00"]);
  expect((yield* buckets).slice(0, 2)).toMatchObject([
    { modelId: "claude-sonnet-4-5", requests: 2, unpriced: 0 },
    { modelId: "outdated", requests: 1, unpriced: 1 },
  ]);
  expect(yield* priceBatch).toEqual(["09:00", "09:15"]);
  expect(yield* priceBatch).toEqual(["09:30", "09:45"]);
  const priced = yield* buckets;
  expect(priced.map((row) => [row.modelId, row.requests, row.unpriced])).toEqual(
    [3, 1, 1, 1].map((requests) => ["claude-sonnet-4-5", requests, 0]),
  );

  yield* db.update(valuations).set({ costUsd: "999" });
  yield* refreshUsage();
  yield* activateCatalog(catalogVersion(bundledEntries));
  expect(yield* priceBatch).toEqual(["09:00"]);
  expect(yield* priceBatch).toEqual(["09:00", "09:15"]);
  expect(yield* priceBatch).toEqual(["09:30", "09:45"]);
  expect(yield* buckets).toEqual(priced);
});

{
  let available = false;
  const normalizer: Normalizer = {
    ...claudeNormalizer,
    normalize: (key, records) => (available ? claudeNormalizer.normalize(key, records) : null),
  };
  dbTest(
    "reprocessing queues retained records even when their earlier normalization produced nothing",
    function* () {
      const db = yield* Db;
      yield* archiveClaude;
      expect((yield* counts).conversations).toBe(0);
      expect(yield* db.select().from(dirtyConversations)).toHaveLength(0);
      available = true;
      expect((yield* reprocessArchive()).queued).toBe(1);
      yield* workOnce();
      const baseline = yield* counts;
      expect(baseline.conversations).toBe(1);
      expect(baseline.costUsd).toBeGreaterThan(0);
      yield* db.update(valuations).set({ costUsd: "999" });
      yield* reprocessArchive();
      yield* workOnce();
      expect(yield* counts).toEqual(baseline);
    },
    { overrides: { claude: normalizer } },
  );
}

dbTest(
  "deleting a conversation purges it, writes a tombstone and blocks resurrection",
  function* () {
    const records = claudeRecords();
    yield* archiveClaude;
    const { id } = yield* theConversation;
    yield* deleteConversation(id);
    expect(yield* counts).toMatchObject({ conversations: 0, messages: 0, requests: 0 });
    const tombstoned = yield* tombstonesSince(undefined);
    expect(tombstoned.map((row) => String(row.conversationKey))).toEqual([claudeKey]);
    const later = yield* ingest(records, machineB);
    expect(later).toMatchObject({
      accepted: keylessRecords,
      duplicates: records.length - keylessRecords,
    });
    yield* workOnce();
    yield* reprocessArchive();
    yield* workOnce();
    expect((yield* counts).conversations).toBe(0);
    const missing = yield* getMessages(id, undefined, 10).pipe(Effect.flip);
    expect(missing._tag).toBe("NotFound");
  },
);

dbTest(
  "tombstone cursors replay their millisecond and include later-visible deletions",
  function* () {
    const db = yield* Db;
    const bury = (key: string, deletedAt: string) =>
      db.execute(sql`INSERT INTO ${tombstones} (provider, conversation_key, deleted_at)
        VALUES ('claude', ${key}, ${deletedAt}::timestamptz)`);
    const since = (cursor?: string) =>
      Effect.map(tombstonesSince(cursor), (rows) =>
        rows.map((row) => String(row.conversationKey)).sort(),
      );
    yield* bury("first", "2026-10-01T00:00:00.123456Z");
    const [first] = yield* tombstonesSince(undefined);
    expect(first?.deletedAt).toBe("2026-10-01T00:00:00.123Z");
    expect(yield* since(first?.deletedAt)).toEqual(["first"]);
    yield* bury("second", "2026-10-01T00:00:00.123900Z");
    yield* bury("third", "2026-10-01T00:00:00.124000Z");
    expect(yield* since(first?.deletedAt)).toEqual(["first", "second", "third"]);
    expect(yield* since("2026-10-01T00:00:00.124Z")).toEqual(["third"]);
  },
);

const commitBeforeTransaction = <A, E>(db: Db["Service"], first: Effect.Effect<A, E, Db>) =>
  new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "transaction") return Reflect.get(target, property, receiver);
      return (...args: Parameters<typeof db.transaction>) =>
        Effect.andThen(first.pipe(Effect.provideService(Db, db)), target.transaction(...args));
    },
  });

dbTest("deletion committed while normalization starts cannot restore the transcript", function* () {
  const db = yield* Db;
  yield* archiveClaude;
  const conversation = yield* theConversation;

  const normalized = yield* normalizeConversation("claude", conversation.conversationKey).pipe(
    Effect.provideService(Db, commitBeforeTransaction(db, deleteConversation(conversation.id))),
  );

  expect(normalized).toBeNull();
  expect(yield* counts).toMatchObject({ conversations: 0, messages: 0, requests: 0 });
  expect(yield* tombstonesSince(undefined)).toHaveLength(1);
});

dbTest("deletion committed while ingestion starts blocks the in-flight records", function* () {
  const db = yield* Db;
  const records = claudeRecords();
  yield* archiveClaude;
  const conversation = yield* theConversation;

  const result = yield* ingest(records, machineB).pipe(
    Effect.provideService(Db, commitBeforeTransaction(db, deleteConversation(conversation.id))),
  );

  expect(result).toMatchObject({
    accepted: keylessRecords,
    duplicates: records.length - keylessRecords,
  });
  yield* workOnce();
  expect(yield* counts).toMatchObject({ conversations: 0, messages: 0, requests: 0 });
  expect(
    yield* rowCount(sourceRecords, eq(sourceRecords.conversationKey, conversation.conversationKey)),
  ).toBe(0);
});

dbTest(
  "the HTTP api enrols a machine, accepts its batches and maps bad tokens, cursors and upstream documents to errors",
  function* () {
    const request = yield* apiClient(upstreamReturning("[]"));
    const decodeUnauthorized = Schema.decodeUnknownSync(Unauthorized);
    const enrolled = yield* request("POST", "/enroll", {
      name: "laptop",
      os: "darwin",
      arch: "arm64",
      agentVersion: "test",
    });
    const { machineId, token } = Schema.decodeUnknownSync(EnrollResponse)(
      yield* jsonBody(enrolled),
    );
    const records = claudeRecords();
    const push = (as: string) =>
      request(
        "POST",
        "/ingest/batches",
        { batchId: crypto.randomUUID(), machineId, agentVersion: "test", records },
        as,
      );
    expect(yield* jsonBody(yield* push(token))).toMatchObject({ accepted: records.length });
    const rejected = yield* push("nope");
    expect(rejected.status).toBe(401);
    expect(decodeUnauthorized(yield* jsonBody(rejected)).reason).toBe("invalid");
    const anonymous = yield* request("GET", "/stats", undefined, "");
    expect(anonymous.status).toBe(401);
    expect(decodeUnauthorized(yield* jsonBody(anonymous)).reason).toBe("missing");
    yield* workOnce();
    expect(yield* jsonBody(yield* request("GET", "/stats"))).toMatchObject({
      overall: { conversations: 1 },
    });
    expect((yield* request("GET", "/conversations?cursor=0%7Cjunk")).status).toBe(400);
    expect((yield* request("POST", "/pricing/refresh")).status).toBe(400);
  },
);

dbTest(
  "successive versions of one record in a batch preserve the final payload and retry result",
  function* () {
    const db = yield* Db;
    const original = claudeRecords()[0]!;
    const changed = edited(original, original.payload + " ");
    const payloads = db.select({ payload: sourceRecords.payload }).from(sourceRecords);
    const batchId = crypto.randomUUID();
    const send = ingest([original, changed, changed], machineA, batchId);
    const result = yield* send;
    expect(result).toMatchObject({ accepted: 1, replaced: 1, duplicates: 1 });
    expect(yield* send).toEqual(result);
    expect(yield* payloads).toEqual([{ payload: changed.payload }]);
    const next = yield* ingest([original, changed]);
    expect(next).toMatchObject({ accepted: 0, replaced: 2, duplicates: 0 });
    expect(yield* payloads).toEqual([{ payload: changed.payload }]);
  },
);

dbTest("an older version of a record that arrives after a newer one is ignored", function* () {
  const db = yield* Db;
  const original = claudeRecords()[0]!;
  const newer = {
    ...edited(original, original.payload + " "),
    observedAt: "2026-09-21T11:00:00.000Z",
  };
  yield* ingest([newer]);
  const late = yield* ingest([original]);
  expect(late).toMatchObject({ accepted: 0, replaced: 0, duplicates: 1 });
  const stored = yield* db.select({ payload: sourceRecords.payload }).from(sourceRecords);
  expect(stored).toEqual([{ payload: newer.payload }]);
});

for (const failure of ["query", "defect"] as const) {
  let attempts = 0;
  const poisonKey = "22222222-2222-4222-8222-222222222222";
  const normalizer: Normalizer = {
    ...claudeNormalizer,
    normalize: (key, records) => {
      const conversation = claudeNormalizer.normalize(key, records);
      if (key !== poisonKey || conversation === null) return conversation;
      attempts += 1;
      if (failure === "defect") throw new Error("broken parser");
      return {
        ...conversation,
        requests: conversation.requests.map((request) => ({
          ...request,
          usage: { ...request.usage, inputTokens: 3_000_000_000 },
        })),
      };
    },
  };
  dbTest(
    `a conversation failing with a ${failure} backs off without blocking valuation, and new records retry it`,
    function* () {
      const db = yield* Db;
      const poison = claudeRecords().map((record) => ({
        ...edited(record, record.payload.replaceAll(claudeKey, poisonKey)),
        streamId: StreamId.make("fixture/jsonl/poison.jsonl"),
      }));
      yield* ingest([...poison, ...claudeRecords()]);
      const work = workOnce().pipe(Effect.timeout("5 seconds"));
      expect((yield* work).valued).toBeGreaterThan(0);
      expect(attempts).toBe(1);
      const [queued] = yield* db.select().from(dirtyConversations);
      expect(queued).toMatchObject({ conversationKey: poisonKey, attempts: 1 });
      expect(queued!.markedAt.getTime()).toBeGreaterThan(Date.now());
      yield* work;
      expect(attempts).toBe(1);
      yield* ingest([edited(poison[0]!, poison[0]!.payload + " ")]);
      yield* work;
      expect(attempts).toBe(2);
    },
    { overrides: { claude: normalizer } },
  );
}

dbTest("re-normalizing an unchanged conversation rewrites none of its rows", function* () {
  const db = yield* Db;
  yield* archiveClaude;
  const versions = db.execute<{ versions: string }>(
    sql`select concat_ws('|',
          (select string_agg(xmin::text, ',' order by id) from messages),
          (select string_agg(xmin::text, ',' order by id) from tool_executions),
          (select string_agg(xmin::text, ',' order by id) from model_requests),
          (select string_agg(xmin::text, ',' order by conversation_id, turn_index) from conversation_turns)
        ) as versions`,
    "objects",
  );
  const before = yield* versions;
  yield* normalizeConversation("claude", claudeKey);
  expect(yield* versions).toEqual(before);
});

{
  let correction: ((request: NormalizedRequest) => Partial<NormalizedRequest>) | undefined;
  const normalizer: Normalizer = {
    ...claudeNormalizer,
    normalize: (key, records) => {
      const conversation = claudeNormalizer.normalize(key, records);
      return (
        conversation && {
          ...conversation,
          requests: conversation.requests.map((request) => ({
            ...request,
            ...correction?.(request),
          })),
        }
      );
    },
  };
  dbTest(
    "normalization applies corrections to request metadata even when billable tokens are unchanged",
    function* () {
      const db = yield* Db;
      yield* archiveClaude;
      const corrections: ReadonlyArray<
        readonly [NonNullable<typeof correction>, Partial<typeof modelRequests.$inferSelect>]
      > = [
        [({ usage }) => ({ usage: { ...usage, reasoningTokens: 7 } }), { reasoningTokens: 7 }],
        [() => ({ routeHint: "openrouter" }), { routeHint: "openrouter", route: "openrouter" }],
        [() => ({ usageBasis: "estimated" }), { usageBasis: "estimated" }],
        [() => ({ sourceRecordKey: "updated" }), { sourceRecordKey: "updated" }],
      ];
      for (const [correct, expected] of corrections) {
        correction = correct;
        yield* normalizeConversation("claude", claudeKey);
        const requests = yield* db.select().from(modelRequests);
        expect(requests.length).toBeGreaterThan(0);
        for (const request of requests) expect(request).toMatchObject(expected);
        correction = undefined;
        yield* normalizeConversation("claude", claudeKey);
      }
      yield* db.update(modelRequests).set({ modelId: "outdated", route: "bedrock" });
      yield* markDirty([{ provider: "claude", conversationKey: claudeKey }]);
      yield* workOnce();
      for (const request of yield* db.select().from(modelRequests)) {
        expect(request.modelId).not.toBe("outdated");
        expect(request.route).toBeNull();
      }
    },
    { overrides: { claude: normalizer } },
  );
}

dbTest(
  "a pricing rule reprices and regroups existing requests, and a refresh keeps it",
  function* () {
    const db = yield* Db;
    yield* archiveClaude;
    const baseline = yield* counts;
    const [{ modelRaw } = { modelRaw: "" }] = yield* db.select().from(modelRequests).limit(1);
    const rate = { kind: "rate", inputPerMillion: 100, outputPerMillion: 100 } as const;

    const rule = yield* upsertRule(modelRaw, rate);
    expect(rule.model).toBe(modelRaw.toLowerCase());
    const ruled = yield* rowCount(modelRequests, eq(modelRequests.modelRaw, modelRaw));
    expect((yield* workOnce()).valued).toBe(ruled);
    const repriced = yield* counts;
    expect(repriced.costUsd).toBeGreaterThan(baseline.costUsd);

    const catalogsAfterRule = yield* rowCount(pricingCatalogs);
    yield* upsertRule(modelRaw, rate);
    expect(yield* rowCount(pricingCatalogs)).toBe(catalogsAfterRule);

    yield* upsertRule(modelRaw, { kind: "alias", target: "grouped-elsewhere" });
    const chained = yield* upsertRule("another-proxy", { kind: "alias", target: modelRaw }).pipe(
      Effect.flip,
    );
    expect(chained._tag).toBe("BadRequest");
    yield* workOnce();
    expect(yield* regroupedRequests).toBeGreaterThan(0);
    const regroupedTurns = yield* rowCount(
      conversationTurns,
      eq(conversationTurns.primaryModelId, "grouped-elsewhere"),
    );
    expect(regroupedTurns).toBeGreaterThan(0);
    expect((yield* counts).costUsd).toBeLessThan(baseline.costUsd);

    yield* deleteRule(modelRaw);
    yield* workOnce();
    expect(yield* counts).toEqual(baseline);
    expect(yield* regroupedRequests).toBe(0);
  },
);

dbTest("the request inspector follows rate, alias and unpriced rules", function* () {
  yield* archiveClaude;
  const db = yield* Db;
  const [request] = yield* db.select().from(modelRequests).limit(1);
  if (request === undefined) return yield* Effect.die("expected a normalized request");

  yield* upsertRule(request.modelRaw, {
    kind: "rate",
    inputPerMillion: 7,
    outputPerMillion: 11,
  });
  yield* workOnce();
  const rated = yield* getRequest(request.id);
  expect(rated.priceEntry).toMatchObject({
    priceKey: `user:${request.modelRaw.toLowerCase()}`,
    inputPerToken: 7e-6,
    outputPerToken: 11e-6,
  });
  expect(rated.valuations.find((valuation) => valuation.active)?.breakdown).toMatchObject({
    inputUsd: expect.closeTo(request.inputTokens * 7e-6, 10),
    outputUsd: expect.closeTo(request.outputTokens * 11e-6, 10),
  });

  yield* upsertRule("inspector-target", {
    kind: "rate",
    inputPerMillion: 2,
    outputPerMillion: 3,
  });
  yield* upsertRule(request.modelRaw, { kind: "alias", target: "inspector-target" });
  yield* workOnce();
  expect((yield* getRequest(request.id)).priceEntry).toMatchObject({
    priceKey: "user:inspector-target",
    inputPerToken: 2e-6,
    outputPerToken: 3e-6,
  });

  yield* upsertRule(request.modelRaw, { kind: "unpriced", reason: "subscription" });
  yield* workOnce();
  expect((yield* getRequest(request.id)).priceEntry).toBeNull();
});

dbTest(
  "a rule saved during a pending refresh keeps the refreshed rates, and regrouping waits for the swap",
  function* () {
    const db = yield* Db;
    yield* archiveClaude;
    const baseline = yield* counts;
    yield* activateCatalog(yield* insertRepricedCatalog());

    const [first] = yield* db
      .select({ modelRaw: modelRequests.modelRaw, modelId: modelRequests.modelId })
      .from(modelRequests)
      .limit(1);
    yield* upsertRule(first?.modelRaw ?? "", { kind: "alias", target: "grouped-elsewhere" });
    const [pending] = yield* db
      .select({ entries: pricingCatalogs.entries })
      .from(pricingCatalogs)
      .where(eq(pricingCatalogs.pending, true));
    expect(pending?.entries).toMatchObject({ primary: { "claude-opus-5": repricedOpus } });

    yield* valuePending(1);
    expect(yield* regroupedRequests).toBe(0);
    expect(yield* counts).toEqual(baseline);
    yield* valuePending(1000);
    expect(yield* regroupedRequests).toBeGreaterThan(0);
    expect(yield* rowCount(pricingCatalogs, eq(pricingCatalogs.pending, true))).toBe(0);
  },
);

dbTest("a rule saved while a refresh is in flight stays in the refreshed catalog", function* () {
  const db = yield* Db;
  const saveRule = upsertRule("racing-model", {
    kind: "rate",
    inputPerMillion: 100,
    outputPerMillion: 100,
  });
  yield* refreshPricing().pipe(
    Effect.provideService(Db, commitBeforeTransaction(db, saveRule)),
    Effect.provide(upstreamReturning("{}")),
  );
  const pending = yield* db
    .select({ entries: pricingCatalogs.entries })
    .from(pricingCatalogs)
    .where(eq(pricingCatalogs.pending, true));
  expect(pending).toMatchObject([{ entries: { rules: { "racing-model": { kind: "rate" } } } }]);
});

dbTest(
  "reprocessing keeps a pending catalog, which takes over once it has priced the rebuilt requests",
  function* () {
    const db = yield* Db;
    yield* archiveClaude;
    const version = yield* insertRepricedCatalog();
    yield* activateCatalog(version);
    yield* reprocessArchive();
    yield* workOnce();
    const [active] = yield* db
      .select({ version: pricingCatalogs.version })
      .from(pricingCatalogs)
      .where(eq(pricingCatalogs.active, true));
    expect(active?.version).toBe(version);
  },
);

dbTest("a superseded catalog loses its valuations once its successor is live", function* () {
  const db = yield* Db;
  yield* archiveClaude;
  const versions: Array<string> = [];
  for (const step of [1, 2]) {
    const version = yield* insertRepricedCatalog([step * 1e-5, 5e-5, 1.25e-5, 1e-6, 2]);
    yield* activateCatalog(version);
    yield* workOnce();
    versions.push(version);
  }
  const kept = yield* db.selectDistinct({ version: valuations.catalogVersion }).from(valuations);
  expect(kept.map((row) => row.version)).toEqual(versions.slice(1));
});

dbTest("a conversation parsed by an older parser version is queued again", function* () {
  const db = yield* Db;
  yield* archiveClaude;
  expect(yield* queueStale()).toBe(0);
  yield* db.update(conversations).set({ parserVersion: 0 });
  expect(yield* queueStale()).toBe(1);
  yield* workOnce();
  const [row] = yield* db.select({ version: conversations.parserVersion }).from(conversations);
  expect(row?.version).toBe(claudeNormalizer.parserVersion);
});

dbTest(
  "commits link to the tightest conversation window on the same project path and follow deletions",
  function* () {
    const db = yield* Db;
    yield* archiveClaude;
    const { id, projectPath } = yield* theConversation;
    if (projectPath === null) return yield* Effect.die("the fixture names no project");

    const tasks = yield* repositoryTasks(machineA);
    expect(tasks).toEqual([{ path: "/home/dev/project", since: "2026-09-21T09:00:00.000Z" }]);

    const repo = "github.com/acme/project";
    const sha = (n: number) => n.toString(16).padStart(40, "0");
    const commit = (n: number, authoredAt: string, ref = "main", onDefaultBranch = true) => ({
      repo,
      sha: sha(n),
      parents: n === 1 ? [] : [sha(n - 1)],
      authoredAt,
      committedAt: authoredAt,
      subject: `commit ${n}`,
      ref,
      onDefaultBranch,
    });
    const result = yield* applyCommitBatch(machineA, {
      machineId: machineA,
      repositories: [{ path: projectPath, repo, remote: repo }],
      commits: [
        commit(1, "2026-09-21T09:00:30.000Z"),
        commit(2, "2026-09-21T10:01:00.000Z"),
        commit(3, "2026-09-21T12:00:00.000Z", "feature", false),
      ],
    });
    expect(result).toEqual({ repositories: 1, commits: 3 });
    const linked = yield* commitsForConversation(id);
    expect(linked.map((row) => row.sha)).toEqual([sha(2), sha(1)]);
    expect(linked[0]?.remote).toBe(repo);

    const tighter = yield* insertConversation({
      projectPath,
      projectKey: "project",
      gitBranch: "main",
      startedAt: new Date("2026-09-21T09:00:20.000Z"),
      endedAt: new Date("2026-09-21T09:00:40.000Z"),
    });
    yield* db.insert(conversationMachines).values({ conversationId: tighter, machineId: machineA });
    yield* relinkConversations([tighter]);
    expect((yield* commitsForConversation(tighter)).map((row) => row.sha)).toEqual([sha(1)]);
    expect((yield* commitsForConversation(id)).map((row) => row.sha)).toEqual([sha(2)]);
    expect((yield* commitsForProject("project")).map((row) => row.sha)).toEqual([sha(2), sha(1)]);

    const moveTo = (path: string) =>
      db.update(conversations).set({ projectPath: path }).where(eq(conversations.id, tighter));
    yield* moveTo("/home/dev/elsewhere");
    yield* relinkConversations([tighter]);
    expect((yield* commitsForConversation(id)).map((row) => row.sha)).toEqual([sha(2), sha(1)]);
    yield* moveTo(projectPath);
    yield* relinkConversations([tighter]);

    yield* deleteConversation(tighter);
    expect((yield* commitsForProject("project")).map((row) => row.sha)).toEqual([sha(2)]);
  },
);

dbTest(
  "analysis buckets every priced request exactly once and exposes per-conversation turns",
  function* () {
    yield* archiveClaude;
    const db = yield* Db;
    const { requests, costUsd } = (yield* computeStats({})).overall;
    const analysis = yield* computeAnalysis({});
    const { byCategory, byModel, byTaskModel = [], reviewTurns = [] } = analysis;
    const conversation = yield* theConversation;
    const { turns } = yield* getConversation(conversation.id);
    const totalOf = <K extends string>(rows: ReadonlyArray<Record<K, number>>, key: K) =>
      rows.reduce((total, row) => total + row[key], 0);

    const attributed = totalOf(byCategory, "costUsd");
    expect(attributed).toBeGreaterThan(0);
    expect(attributed + analysis.unattributedCostUsd).toBeCloseTo(costUsd, 6);
    expect(analysis.attributedCostUsd).toBeCloseTo(attributed, 6);
    expect(totalOf(byModel, "costUsd")).toBeCloseTo(attributed, 6);
    expect(totalOf(byTaskModel, "costUsd")).toBeCloseTo(attributed, 6);
    expect(turns.length).toBe(totalOf(byCategory, "turns"));
    expect(totalOf(turns, "requests")).toBe(requests);
    expect(totalOf(byModel, "requests")).toBe(requests);
    expect(turns[0]?.userExcerpt).not.toBe("");
    expect(reviewTurns[0]?.conversationId).toBe(conversation.id);
    expect(turns.map((turn) => turn.messageKey)).toContain(reviewTurns[0]!.messageKey);
    const [request] = yield* db
      .select()
      .from(modelRequests)
      .where(isNotNull(modelRequests.turnIndex))
      .limit(1);
    yield* db.insert(modelRequests).values({
      ...request!,
      id: crypto.randomUUID(),
      requestKey: "previous-period",
      requestedAt: new Date("2000-01-01T00:00:00Z"),
    });
    const partial = yield* computeAnalysis({ from: "2001-01-01" });
    expect(partial.byModel).toEqual(byModel);
    expect(totalOf(partial.byTaskModel ?? [], "turns")).toBe(turns.length - 1);

    expect(yield* computeAnalysis({ provider: "codex" })).toMatchObject({
      byCategory: [],
      attributedCostUsd: 0,
      unattributedCostUsd: 0,
    });
  },
);

dbTest("concurrent retries acknowledge one batch exactly once", function* () {
  yield* insertMachines;
  const records = claudeRecords();
  const send = ingest(records, machineA, crypto.randomUUID());
  const results = yield* Effect.all([send, send], { concurrency: 2 });
  expect(results[0]).toEqual(results[1]);
  expect(results[0].accepted).toBe(records.length);
  expect(yield* rowCount(sourceRecords)).toBe(records.length);
});

dbTest("a machine cannot reuse another machine's batch acknowledgement", function* () {
  const batchId = crypto.randomUUID();
  yield* ingest(claudeRecords(), machineA, batchId);
  const rejected = yield* ingest([], machineB, batchId).pipe(Effect.flip);
  expect(rejected._tag).toBe("BadRequest");
});
