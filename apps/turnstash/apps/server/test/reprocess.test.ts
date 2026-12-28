import { expect } from "bun:test";
import { randomBytes } from "node:crypto";

import {
  omitInlineImages,
  parseJsonObject,
  sha256Hex,
  type SourceDescriptor,
  streamIdOf,
} from "@aqt/turnstash-core";
import { claudeNormalizer } from "@aqt/turnstash-providers";
import { asc, eq, isNotNull, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber, Metric, type Schema } from "effect";

import { getBlob, setRecordBlobs } from "../src/blobs.ts";
import { deleteConversation } from "../src/conversations.ts";
import { Db, inTransaction } from "../src/db/client.ts";
import {
  blobs,
  conversations,
  messages,
  modelRequests,
  recordBlobs,
  recordSegments,
  sourceRecords,
} from "../src/db/schema.ts";
import { normalizeConversation, normalizeDirty } from "../src/normalize.ts";
import { Normalizers } from "../src/registry.ts";
import { reprocessArchive } from "../src/reprocess.ts";
import { payloadsOf, sealConversation, sealIdle } from "../src/segments.ts";
import { archiveRows, sampleArchive, unpricedRequests } from "../src/telemetry.ts";
import { workOnce } from "../src/worker.ts";
import {
  dbTest,
  edited,
  ingest,
  jsonlRecords,
  rowCount,
  theConversation,
  wireRecord,
} from "./support.ts";

const observedAt = "2026-10-17T10:00:00.000Z";
const codexKey = "00000000-0000-7000-0000-00000000bbbb";
const rollout = `sessions/2026/09/20/rollout-2026-09-20T10-58-17-${codexKey}.jsonl`;
const codexRecords = () => jsonlRecords("codex", `codex/${rollout}`, `fixture/jsonl/${rollout}`);

const stored = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db
    .select({
      id: sourceRecords.id,
      hash: sourceRecords.contentHash,
      payload: sourceRecords.payload,
      segmentRef: sourceRecords.segmentRef,
    })
    .from(sourceRecords)
    .orderBy(asc(sourceRecords.id));
  const payloads = yield* payloadsOf(rows);
  return rows.map((row) => ({ hash: row.hash, payload: payloads.get(row.id) ?? "" }));
});

const untrimmedCodex = Effect.map(Normalizers, ({ codex, ...rest }) => ({
  ...rest,
  codex: {
    id: codex.id,
    parserVersion: codex.parserVersion,
    conversationKeyOf: codex.conversationKeyOf,
    normalize: codex.normalize,
  },
}));

const conversation = Effect.gen(function* () {
  const db = yield* Db;
  return {
    messages: yield* db
      .select({ key: messages.messageKey, parts: messages.parts, text: messages.text })
      .from(messages)
      .orderBy(asc(messages.seq)),
    requests: yield* db
      .select({ key: modelRequests.requestKey, output: modelRequests.outputTokens })
      .from(modelRequests)
      .orderBy(asc(modelRequests.requestKey)),
  };
});

const reportedRows = (table: string) =>
  Effect.map(Metric.value(Metric.withAttributes(archiveRows, { table })), ({ value }) => value);

dbTest("archive gauges match the stored rows before and after pricing", function* () {
  yield* Effect.gen(function* () {
    yield* ingest(codexRecords());
    yield* normalizeDirty(1);
    const built = yield* conversation;
    expect(built.requests.length).toBeGreaterThan(0);

    yield* sampleArchive();
    expect(yield* reportedRows("conversations")).toBe(1);
    expect(yield* reportedRows("messages")).toBe(built.messages.length);
    expect(yield* reportedRows("requests")).toBe(built.requests.length);
    expect((yield* Metric.value(unpricedRequests)).value).toBe(built.requests.length);

    yield* workOnce();
    yield* sampleArchive();
    expect(yield* reportedRows("valuations")).toBe(built.requests.length);
    expect((yield* Metric.value(unpricedRequests)).value).toBe(0);
  }).pipe(Effect.provideService(Metric.MetricRegistry, new Map()));
});

dbTest(
  "reprocessing trims records stored before their provider's trim and rebuilds the same conversation",
  function* () {
    yield* ingest(codexRecords()).pipe(Effect.provideService(Normalizers, yield* untrimmedCodex));
    yield* workOnce();
    const before = yield* stored;
    const built = yield* conversation;
    expect(before.some((row) => row.payload.includes("encrypted_content"))).toBe(true);

    const result = yield* reprocessArchive();
    expect(result.trimmed).toBeGreaterThan(0);
    expect(result.queued).toBe(1);
    yield* workOnce();

    const after = yield* stored;
    expect(after.map((row) => row.hash)).toEqual(before.map((row) => row.hash));
    expect(after.some((row) => row.payload.includes("encrypted_content"))).toBe(false);
    expect(yield* conversation).toEqual(built);
  },
);

const image = "iVBOR".padEnd(2000, "A");
const imageData = Buffer.from(image, "base64");
const imageSha256 = sha256Hex(imageData);

const sessionOf = (digit: string) => "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replaceAll("x", digit);
const sessionA = sessionOf("2");
const sessionB = sessionOf("3");
const sessionC = sessionOf("4");

const userLine = (sessionId: string, content: unknown, line = 0) =>
  wireRecord(
    "claude",
    `fixture/jsonl/projects/example-slug/${sessionId}.jsonl`,
    String(line),
    JSON.stringify({
      type: "user",
      uuid: `00000000-0000-4000-8000-${String(line).padStart(12, "0")}`,
      sessionId,
      timestamp: observedAt,
      message: { role: "user", content },
    }),
  );
const imagePrompt = (session: string, result?: string) =>
  userLine(session, [
    { type: "text", text: "what is this" },
    ...(result ? [{ type: "tool_result", tool_use_id: "read", content: result }] : []),
    { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
  ]);

dbTest(
  "inline images move into blobs under their sha256, on ingest and when reprocessing older records",
  function* () {
    const db = yield* Db;
    const prompt = imagePrompt(sessionA);
    yield* ingest([prompt]);
    const ingested = yield* stored;
    expect(ingested.map((row) => row.hash)).toEqual([prompt.contentHash]);
    expect(ingested.map((row) => row.payload.includes("iVBOR"))).toEqual([false]);
    expect(yield* getBlob(imageSha256)).toEqual(imageData);

    // An archive written before images moved out of their records.
    yield* db.update(sourceRecords).set({ payload: prompt.payload });
    yield* db.delete(recordBlobs);
    yield* db.delete(blobs);
    expect((yield* reprocessArchive()).trimmed).toBe(1);
    expect(yield* stored).toEqual(ingested);
    expect(yield* getBlob(imageSha256)).toEqual(imageData);
    yield* workOnce();
    const { messages: built } = yield* conversation;
    expect(built.flatMap((message) => message.parts)).toContainEqual({
      type: "image",
      mediaType: "image/png",
      bytes: 1500,
      sha256: imageSha256,
    });
  },
);

dbTest(
  "reprocessing retains old blob references when a record also gains an attachment",
  function* () {
    const db = yield* Db;
    const prompt = imagePrompt(sessionA);
    yield* ingest([prompt]);
    const [archived] = yield* stored;
    const document = Buffer.alloc(1200, 42);
    yield* db.update(sourceRecords).set({
      payload: JSON.stringify(
        Object.assign({}, parseJsonObject(archived!.payload), {
          document: { type: "base64", data: document.toString("base64") },
        }),
      ),
    });
    expect((yield* reprocessArchive()).trimmed).toBe(1);
    expect(yield* getBlob(imageSha256)).toEqual(imageData);
    expect(yield* getBlob(sha256Hex(document))).toEqual(document);
    expect(yield* rowCount(recordBlobs)).toBe(2);
    expect((yield* reprocessArchive()).trimmed).toBe(0);
    expect(yield* getBlob(imageSha256)).toEqual(imageData);
  },
);

dbTest("an image-free edit retains only files already linked to that record", function* () {
  const db = yield* Db;
  const data = Buffer.from("tool image");
  const original = imagePrompt(sessionA, `data:image/png;base64,${data.toString("base64")}`);
  const other = imagePrompt(sessionB);
  yield* ingest([original]);
  const updated = original.payload.replace("what is this", "what changed");
  yield* ingest([
    { ...edited(original, updated), payload: omitInlineImages(updated) },
    { ...other, payload: omitInlineImages(other.payload) },
  ]);
  yield* workOnce();
  expect(yield* getBlob(imageSha256)).toEqual(imageData);
  expect(yield* getBlob(sha256Hex(data))).toEqual(data);
  const linked = yield* db
    .select({ record: sourceRecords.conversationKey })
    .from(recordBlobs)
    .innerJoin(sourceRecords, eq(sourceRecords.id, recordBlobs.recordId));
  expect(linked.map((item) => item.record)).toEqual([sessionA, sessionA]);
  const files = (yield* conversation).messages.flatMap((message) =>
    message.parts.filter((part) => part.type === "image"),
  );
  expect(files).toHaveLength(3);
  expect(files.some((file) => file.sha256 === sha256Hex(data))).toBe(true);
  expect(files.filter((file) => file.sha256 === imageSha256)).toHaveLength(1);
});

dbTest("replacing a record cleans up only its removed blob references", function* () {
  const db = yield* Db;
  const prompt = imagePrompt(sessionA);
  yield* ingest([prompt]);
  const unrelated = Buffer.from("unrelated");
  yield* db.insert(blobs).values({ sha256: sha256Hex(unrelated), data: unrelated });
  const payload = prompt.payload.replace(image, "AA==");
  yield* ingest([edited(prompt, payload)]);
  expect(
    (yield* db.select({ sha256: blobs.sha256 }).from(blobs)).map((row) => row.sha256).toSorted(),
  ).toEqual([sha256Hex(unrelated), sha256Hex(Buffer.from([0]))].toSorted());
  expect(yield* getBlob(sha256Hex(Buffer.from([0])))).toEqual(Buffer.from([0]));
});

dbTest(
  "removing the last blob reference waits for a concurrent upload of the same bytes",
  function* () {
    const db = yield* Db;
    yield* ingest([imagePrompt(sessionB), imagePrompt(sessionC)]);
    const [first, second] = yield* db.select({ id: sourceRecords.id }).from(sourceRecords);
    const empty = { blobs: new Map<string, Buffer>(), sha256s: new Set<string>() };
    yield* inTransaction(setRecordBlobs([{ id: second!.id, ...empty }]));
    const backendPid = Effect.gen(function* () {
      const [backend] = yield* (yield* Db).execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
        "objects",
      );
      return backend!.pid;
    });
    const uploaded = yield* Deferred.make<number>();
    const removing = yield* Deferred.make<number>();
    const release = yield* Deferred.make<void>();
    const uploading = yield* inTransaction(
      Effect.gen(function* () {
        const upload = {
          blobs: new Map([[imageSha256, imageData]]),
          sha256s: new Set([imageSha256]),
        };
        yield* setRecordBlobs([{ id: second!.id, ...upload }]);
        yield* Deferred.succeed(uploaded, yield* backendPid);
        yield* Deferred.await(release);
      }),
    ).pipe(Effect.forkScoped);
    const uploaderPid = yield* Deferred.await(uploaded);
    const removal = yield* inTransaction(
      Effect.gen(function* () {
        yield* Deferred.succeed(removing, yield* backendPid);
        yield* setRecordBlobs([{ id: first!.id, ...empty }]);
      }),
    ).pipe(Effect.forkScoped);
    const removerPid = yield* Deferred.await(removing);
    yield* db
      .execute<{ blocked: boolean }>(
        sql`SELECT ${uploaderPid} = ANY(pg_blocking_pids(${removerPid})) AS blocked`,
        "objects",
      )
      .pipe(
        Effect.repeat({ until: ([state]) => state?.blocked === true }),
        Effect.timeout("5 seconds"),
      );
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(uploading);
    yield* Fiber.join(removal);
    expect(
      yield* db.select().from(recordBlobs).where(eq(recordBlobs.recordId, second!.id)),
    ).toEqual([{ recordId: second!.id, sha256: imageSha256 }]);
    expect(yield* getBlob(imageSha256)).toEqual(imageData);
  },
);

dbTest(
  "an image in two conversations is stored once and deleted with the last of them",
  function* () {
    const db = yield* Db;
    yield* ingest([imagePrompt(sessionB), imagePrompt(sessionC)]);
    yield* workOnce();
    const storedHashes = db.select({ sha256: blobs.sha256 }).from(blobs);
    expect(yield* storedHashes).toEqual([{ sha256: imageSha256 }]);

    const [first, second] = yield* db.select({ id: conversations.id }).from(conversations);
    yield* deleteConversation(first!.id);
    expect(yield* storedHashes).toEqual([{ sha256: imageSha256 }]);
    yield* deleteConversation(second!.id);
    expect(yield* storedHashes).toEqual([]);
  },
);

dbTest(
  "reprocessing removes OpenCode file store records whose readable database row the archive holds",
  function* () {
    const root = { path: "/home/dev/.local/share/opencode", label: "opencode" };
    const record = (source: SourceDescriptor, key: string, payload: Schema.JsonObject) =>
      wireRecord("opencode", streamIdOf(source), key, JSON.stringify(payload));
    const database: SourceDescriptor = {
      kind: "sqlite",
      root,
      relativePath: "opencode.db",
      table: "part",
      keyColumn: "id",
    };
    const row = { message_id: "msg_1", session_id: "ses_1" };
    const rows = [
      { id: "prt_1", ...row, data: "{}" },
      { id: "prt_2", ...row, data: "@@@" },
      { id: "prt_3", ...row, data: JSON.stringify({ text: "a\u0000b" }) },
      { id: "prt_4", ...row },
      { id: "prt_5", message_id: "msg_1", data: "{}" },
    ];
    const files = rows.map(({ id }) =>
      record({ kind: "json", root, relativePath: `storage/part/msg_1/${id}.json` }, "0", {
        id,
        messageID: "msg_1",
        sessionID: "ses_1",
        type: "text",
        text: id,
      }),
    );
    yield* ingest([...rows.map((part) => record(database, part.id, part)), ...files]);

    expect((yield* reprocessArchive()).opencodeFileTwins).toBe(1);
    const kept = new Set((yield* stored).map(({ payload }) => payload));
    expect(files.map(({ payload }) => kept.has(payload))).toEqual([false, true, true, true, true]);
  },
);

dbTest(
  "a sealed conversation normalizes as before, and a record replaced after sealing is read from its row",
  function* () {
    const db = yield* Db;
    const records = codexRecords();
    yield* ingest(records);
    yield* workOnce();
    const before = yield* stored;
    const built = yield* conversation;

    expect(yield* sealIdle(0)).toEqual({ conversations: 1, records: records.length });
    const inline = rowCount(sourceRecords, isNotNull(sourceRecords.payload));
    expect(yield* inline).toBe(0);
    expect(yield* stored).toEqual(before);
    yield* normalizeConversation("codex", codexKey);
    expect(yield* conversation).toEqual(built);

    const last = records.at(-1)!;
    const payload = JSON.stringify(
      Object.assign({}, parseJsonObject(last.payload), { resent: true }),
    );
    yield* ingest([{ ...edited(last, payload), observedAt: "2026-10-18T10:00:00.000Z" }]);
    expect(yield* inline).toBe(1);
    const after = yield* stored;
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    expect(after.at(-1)?.payload).toContain('"resent":true');
    yield* workOnce();
    expect(yield* conversation).toEqual(built);

    yield* reprocessArchive();
    const [segment] = yield* db.select({ records: recordSegments.records }).from(recordSegments);
    expect(segment?.records).toBe(records.length - 1);
  },
);

dbTest(
  "reprocessing trims sealed records, and deleting the conversation removes its segments",
  function* () {
    yield* ingest(codexRecords()).pipe(Effect.provideService(Normalizers, yield* untrimmedCodex));
    yield* workOnce();
    const before = yield* stored;
    const built = yield* conversation;
    yield* sealIdle(0);

    expect((yield* reprocessArchive()).trimmed).toBeGreaterThan(0);
    yield* workOnce();
    const after = yield* stored;
    expect(after.map((row) => row.hash)).toEqual(before.map((row) => row.hash));
    expect(after.some((row) => row.payload.includes("encrypted_content"))).toBe(false);
    expect(yield* conversation).toEqual(built);

    yield* deleteConversation((yield* theConversation).id);
    expect(yield* rowCount(recordSegments)).toBe(0);
    expect(yield* rowCount(sourceRecords)).toBe(0);
  },
);

dbTest(
  "a sealed conversation that receives a new record normalizes with it and leaves its sealed records as they are",
  function* () {
    const prompt = "please review the build output\n".repeat(40);
    const first = userLine(sessionA, "build it");
    const blob = {
      type: "api-request-blob",
      sessionId: sessionA,
      hash: "b".repeat(64),
      message: { role: "user", content: [{ type: "text", text: prompt }] },
    };
    const records = [
      first,
      wireRecord("claude", first.streamId, "100", JSON.stringify(blob)),
      userLine(sessionA, prompt, 5000),
    ];
    yield* ingest(records.slice(0, 2));
    yield* workOnce();
    expect(yield* sealIdle(0)).toEqual({ conversations: 1, records: 2 });

    yield* ingest(records.slice(2));
    yield* normalizeConversation("claude", sessionA);
    const expected = claudeNormalizer.normalize(sessionA, records);
    expect((yield* conversation).messages.map((message) => message.key)).toEqual(
      expected?.messages.map((message) => message.messageKey) ?? [],
    );
    expect((yield* stored).map((row) => row.payload)).toEqual(
      records.map((record) => record.payload),
    );
  },
);

dbTest("a sealed conversation whose segment compresses poorly reads back", function* () {
  for (let line = 0; line < 4; line++)
    yield* ingest([userLine(sessionA, randomBytes(4_500_000).toString("base64"), line)]);
  yield* workOnce();
  expect(yield* sealIdle(0)).toEqual({ conversations: 1, records: 4 });

  yield* normalizeConversation("claude", sessionA);
  expect((yield* theConversation).messageCount).toBe(4);
});

dbTest("a conversation that received records after the idle listing stays unsealed", function* () {
  const records = codexRecords();
  yield* ingest(records);

  expect(yield* sealConversation("codex", codexKey, 0)).toBe(0);
  yield* workOnce();
  expect(yield* sealConversation("codex", codexKey, 1)).toBe(0);
  expect(yield* sealConversation("codex", codexKey, 0)).toBe(records.length);
});
