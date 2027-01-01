import { expect } from "bun:test";

import { Schema } from "effect";

import { Db } from "../src/db/client.ts";
import { valuations } from "../src/db/schema.ts";
import {
  apiClient,
  dbTest,
  insertConversation,
  insertMessages,
  insertRequests,
  insertTools,
  jsonBody,
} from "./support.ts";

const page = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.String,
    nextCursor: Schema.NullOr(Schema.String),
    totalEvents: Schema.Number,
    items: Schema.Array(Schema.Json),
  }),
);

dbTest(
  "Argus can page through model changes and tool outcomes without reading the transcript",
  function* () {
    const request = yield* apiClient();
    const id = yield* insertConversation({ title: "private title" });
    const path = `/conversations/${id}/timeline`;
    const at = new Date("2026-09-21T10:00:00Z");
    yield* insertRequests(id, [
      { requestKey: "b", modelId: "second", requestedAt: at },
      { requestKey: "a", modelId: "first", requestedAt: at, costUsd: 0.125 },
    ]);
    yield* insertTools(id, [
      {
        toolKey: "private key",
        name: "Read",
        startedAt: at,
        input: { file: "private path" },
        output: "private output",
      },
      { name: "Check", status: "error" },
    ]);
    const first = yield* request("GET", path + "?limit=1");
    expect(first.status).toBe(200);
    const a = page(yield* jsonBody(first));
    expect(a.totalEvents).toBe(4);
    expect(a.items).toMatchObject([{ kind: "request", modelId: "first", costUsd: 0.125 }]);
    const next = path + `?cursor=${a.nextCursor}&expectedVersion=${a.version}`;
    const tail = yield* jsonBody(yield* request("GET", next));
    expect(JSON.stringify(tail)).not.toContain("private");
    const b = page(tail);
    expect(b.version).toBe(a.version);
    expect(b.nextCursor).toBeNull();
    expect(b.items).toMatchObject([
      { kind: "request", modelId: "second", previousModelId: "first", costUsd: null },
      { kind: "tool", toolName: "Read", toolStatus: "ok", timestamp: at.toISOString() },
      {
        kind: "tool",
        toolName: "Check",
        toolStatus: "error",
        timestamp: null,
        cumulativeCostUsd: 0.125,
      },
    ]);
    const db = yield* Db;
    yield* db.update(valuations).set({ costUsd: "0.5" });
    expect((yield* request("GET", next)).status).toBe(409);
    const updated = page(yield* jsonBody(yield* request("GET", path + "?limit=1")));
    expect(updated.items).toMatchObject([{ cumulativeCostUsd: 0.5 }]);
    yield* insertRequests(id, [{ modelId: "third", costUsd: 1 }]);
    expect((yield* request("GET", next.replace(a.version, updated.version))).status).toBe(409);
    expect((yield* request("GET", path + `?cursor=${a.nextCursor}`)).status).toBe(400);
    const empty = yield* insertConversation();
    expect(
      page(yield* jsonBody(yield* request("GET", `/conversations/${empty}/timeline`))).items,
    ).toEqual([]);
    expect((yield* request("GET", `/conversations/${crypto.randomUUID()}/timeline`)).status).toBe(
      404,
    );
  },
);

dbTest("the transcript and Argus list a message's requests in the same order", function* () {
  const request = yield* apiClient();
  const id = yield* insertConversation();
  const path = `/conversations/${id}`;
  const messageKey = "reply";
  yield* insertMessages(id, [{ messageKey }]);
  const at = new Date("2026-09-21T10:00:00Z");
  yield* insertRequests(id, [
    { messageKey, requestKey: "a", modelId: "last", requestedAt: new Date(at.getTime() + 1) },
    { messageKey, requestKey: "b#0", modelId: "second", requestedAt: at },
    { messageKey, requestKey: "b", modelId: "first", requestedAt: at },
  ]);
  const models = [{ modelId: "first" }, { modelId: "second" }, { modelId: "last" }];
  expect(yield* jsonBody(yield* request("GET", path + "/timeline"))).toMatchObject({
    items: models,
  });
  const reply = yield* request("GET", path + "/messages?view=transcript&limit=1");
  expect(yield* jsonBody(reply)).toMatchObject({ items: [{ requests: models }] });
});
