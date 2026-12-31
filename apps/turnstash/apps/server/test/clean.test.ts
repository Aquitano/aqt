import { expect } from "bun:test";

import type { WireRecord } from "@aqt/turnstash-core";
import { claudeNormalizer } from "@aqt/turnstash-providers";
import { asc, eq, like, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber, type Schema } from "effect";

import { cleanIdle } from "../src/clean.ts";
import { Db, inTransaction } from "../src/db/client.ts";
import {
  conversations,
  messages,
  modelRequests,
  sourceRecords,
  toolExecutions,
  usageBuckets,
} from "../src/db/schema.ts";
import { reprocessArchive } from "../src/reprocess.ts";
import { search } from "../src/search.ts";
import { workOnce } from "../src/worker.ts";
import { dbTest, edited, ingest, wireRecord } from "./support.ts";

type Fields = Readonly<Record<string, Schema.Json>>;

const session = "20000000-0000-4000-8000-000000000000";
const at = (line: number) =>
  new Date(Date.parse("2026-10-17T10:00:00Z") + line * 1000).toISOString();
const claudeLine = (line: number, body: Fields, sessionId = session) =>
  wireRecord(
    "claude",
    `fixture/jsonl/projects/slug/${sessionId}.jsonl`,
    String(line),
    JSON.stringify({
      uuid: `00000000-0000-4000-8000-${String(line).padStart(12, "0")}`,
      sessionId,
      timestamp: at(line),
      ...body,
    }),
  );

const call = (line: number, id: string, name: string, input: Fields) =>
  claudeLine(line, {
    type: "assistant",
    message: {
      id: `msg_${line}`,
      role: "assistant",
      model: "claude-sonnet-4-5",
      usage: { input_tokens: 100 + line, output_tokens: 7 },
      content: [{ type: "tool_use", id, name, input }],
    },
  });
const result = (line: number, id: string, content: string, fields: Fields = {}, copy?: Fields) =>
  claudeLine(line, {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content, ...fields }],
    },
    ...(copy === undefined ? {} : { toolUseResult: copy }),
  });

const long = (word: string) => `first ${word}\n${`${word} `.repeat(2000)}\nlast ${word}`;
const claudeSession = [
  claudeLine(0, { type: "user", message: { role: "user", content: `Fix it. ${long("prompt")}` } }),
  call(1, "read", "Read", { file_path: "/work/lamp.ts" }),
  result(2, "read", long("lamp"), {}, { file: { content: `copy ${long("lamp")}` } }),
  call(3, "build", "Bash", { command: "make lamp" }),
  result(4, "build", long("built"), {}, { stdout: long("built") }),
  call(5, "failed", "Bash", { command: "make shade" }),
  result(6, "failed", `Exit code 2\n${long("shade")}`, { is_error: true }),
  call(7, "warned", "Bash", { command: "make cord | tail" }),
  result(8, "warned", `${long("cord")}\nlamp.ts: error TS2741: Property 'wick' is missing`),
  call(9, "edit", "Write", { file_path: "/work/lamp.ts", content: long("lamp") }),
  result(10, "edit", long("written")),
  claudeLine(11, { type: "api-request", body: long("request") }),
];

const backdate = Effect.flatMap(Db, (db) =>
  db.update(sourceRecords).set({ ingestedAt: sql`now() - interval '30 days'` }),
);
const archive = Effect.fn(function* (...records: ReadonlyArray<WireRecord>) {
  yield* ingest(records);
  yield* workOnce();
  yield* backdate;
});

const outputs = Effect.gen(function* () {
  const rows = yield* (yield* Db)
    .select({ key: toolExecutions.toolKey, output: toolExecutions.output })
    .from(toolExecutions);
  return Object.fromEntries(rows.map((row) => [row.key, row.output ?? ""]));
});
const payloads = Effect.flatMap(Db, (db) =>
  db
    .select({ payload: sourceRecords.payload, hash: sourceRecords.contentHash })
    .from(sourceRecords)
    .orderBy(asc(sourceRecords.id)),
);
const kept = Effect.gen(function* () {
  const db = yield* Db;
  return {
    messages: yield* db
      .select({ key: messages.messageKey, text: messages.text, parts: messages.parts })
      .from(messages)
      .orderBy(messages.seq),
    calls: yield* db
      .select({
        key: toolExecutions.toolKey,
        input: toolExecutions.input,
        ok: toolExecutions.status,
      })
      .from(toolExecutions)
      .orderBy(toolExecutions.toolKey),
    requests: yield* db
      .select({ key: modelRequests.requestKey, input: modelRequests.inputTokens })
      .from(modelRequests)
      .orderBy(modelRequests.requestKey),
    usage: yield* db.select().from(usageBuckets).orderBy(usageBuckets.bucketStart),
  };
});

dbTest("cleaning cuts what worked and keeps errors, prompts, edits and usage", function* () {
  yield* archive(...claudeSession);
  const before = yield* outputs;
  const untouched = yield* kept;
  const stored = yield* payloads;

  const preview = yield* cleanIdle(14, { preview: true });
  expect(preview).toMatchObject({
    sessions: 1,
    failed: 0,
    reads: { items: 1 },
    output: { items: 1 },
    internal: { items: 1 },
  });
  expect(yield* payloads).toEqual(stored);

  expect(yield* cleanIdle(14)).toEqual(preview);
  const after = yield* outputs;
  const day = new Date().toISOString().slice(0, 10);
  expect(after["read"]).toBe(`[TurnStash removed 10.0 KB here on ${day} to save space]`);
  expect(after["build"]).toStartWith("first built\n");
  expect(after["build"]).toContain(`KB here on ${day} to save space]`);
  expect(after["build"]).toEndWith("\nlast built");
  expect(after["build"]!.length).toBeLessThan(2500);
  for (const key of ["failed", "warned", "edit"]) expect(after[key]).toBe(before[key]);
  expect(yield* kept).toEqual(untouched);
  expect((yield* search({ q: "TS2741" })).hits).toHaveLength(1);
  // Neither copy of the file is left in the raw records, and neither is the text of the request.
  const raw = (yield* payloads).map(({ payload }) => payload);
  expect(raw[2]).not.toContain("lamp lamp");
  expect(raw[11]).not.toContain("request request");
  expect(raw[9]).toBe(stored[9]!.payload);

  expect((yield* cleanIdle(14)).sessions).toBe(0);
});

dbTest(
  "neither a reprocess, a second sync nor a resumed session brings back what was cut",
  function* () {
    const db = yield* Db;
    yield* archive(...claudeSession);
    yield* cleanIdle(14);
    const cleaned = yield* outputs;
    const stored = yield* payloads;

    yield* reprocessArchive();
    yield* workOnce();
    expect(yield* outputs).toEqual(cleaned);
    expect(yield* payloads).toEqual(stored);

    // An agent that lost its state sends everything again.
    expect(yield* ingest(claudeSession)).toMatchObject({
      accepted: 0,
      replaced: 0,
      duplicates: claudeSession.length,
    });
    expect(yield* payloads).toEqual(stored);
    expect((yield* workOnce()).normalized).toBe(0);

    yield* ingest([
      call(20, "again", "Read", { file_path: "/work/cord.ts" }),
      result(21, "again", long("cord")),
    ]);
    yield* workOnce();
    expect(yield* outputs).toEqual({ ...cleaned, again: long("cord") });
    expect((yield* cleanIdle(14)).sessions).toBe(0);
    yield* backdate;
    expect(yield* cleanIdle(14)).toMatchObject({ sessions: 1, reads: { items: 1 } });
    expect((yield* outputs)["read"]).toBe(cleaned["read"]);
    expect(
      yield* db.select().from(modelRequests).where(like(modelRequests.requestKey, "msg_%")),
    ).toHaveLength(6);
  },
);

dbTest("a session that is still in use is left alone", function* () {
  yield* ingest(claudeSession);
  expect((yield* cleanIdle(14)).sessions).toBe(0);
  yield* workOnce();
  // It ended long ago, but its records have just arrived.
  expect((yield* cleanIdle(14)).sessions).toBe(0);
  yield* backdate;
  expect((yield* cleanIdle(36_500)).sessions).toBe(0);
  const [last] = claudeSession.slice(-1);
  yield* ingest([
    { ...edited(last!, `${last!.payload} `), observedAt: "2026-12-01T10:00:00.000Z" },
  ]);
  yield* backdate;
  expect((yield* cleanIdle(14)).sessions).toBe(0);
});

dbTest("output that names an image stays whole, so the image keeps its record", function* () {
  const marker = `{"omitted":"base64","bytes":1500,"sha256":"${"a".repeat(64)}"}`;
  const output = `${long("lamp")}\n{"type":"image","data":${marker}}\n${long("lamp")}`;
  yield* archive(
    call(1, "shot", "Bash", { command: "make shot" }),
    result(2, "shot", output),
    call(3, "build", "Bash", { command: "make lamp" }),
    result(4, "build", long("built")),
  );
  expect(yield* cleanIdle(14)).toMatchObject({ output: { items: 1 } });
  expect((yield* outputs)["shot"]).toBe(output);
});

dbTest("cleaning keeps the image names that an upload writes at the same time", function* () {
  yield* archive(...claudeSession);
  const naming = yield* Deferred.make<void>();
  const upload = yield* inTransaction(
    Effect.gen(function* () {
      yield* (yield* Db).execute(sql`UPDATE source_records
        SET payload = replace(payload, '"tool_result"', '"tool_result","image":"named"')`);
      yield* Deferred.succeed(naming, undefined);
      yield* Effect.sleep("300 millis");
    }),
  ).pipe(Effect.forkScoped);
  yield* Deferred.await(naming);
  expect((yield* cleanIdle(14)).sessions).toBe(1);
  yield* Fiber.join(upload);
  const [, , read] = yield* payloads;
  expect(read?.payload).toContain('"image":"named"');
  expect(read?.payload).toContain("TurnStash removed");
});

const codexSession = "00000000-0000-7000-0000-0000000000aa";
const codexLine = (line: number, type: string, payload: Fields) =>
  wireRecord(
    "codex",
    `fixture/jsonl/sessions/2026/10/17/rollout-2026-10-17T10-00-00-${codexSession}.jsonl`,
    String(line),
    JSON.stringify({ timestamp: at(line), type, payload }),
  );
const script = (line: number, id: string, input: string, output: string) => [
  codexLine(line, "response_item", { type: "custom_tool_call", call_id: id, name: "exec", input }),
  codexLine(line + 1, "response_item", {
    type: "custom_tool_call_output",
    call_id: id,
    output: `Script completed\nWall time 1s\n${output}`,
  }),
];
const commandEnd = (line: number, exitCode: number) =>
  codexLine(line, "event_msg", {
    type: "item_completed",
    item: { type: "CommandExecution", exit_code: exitCode, aggregated_output: long("event") },
  });

dbTest("a Codex script is cut only when it calls nothing but the shell", function* () {
  yield* archive(
    codexLine(0, "session_meta", { id: codexSession, timestamp: at(0), cwd: "/work" }),
    ...script(1, "shell", 'await tools.exec_command({ cmd: "make" })', long("made")),
    ...script(3, "agent", "await tools.spawn_agent({ task: 1 })", long("report")),
    commandEnd(5, 0),
    commandEnd(6, 1),
  );
  expect(yield* cleanIdle(14)).toMatchObject({ output: { items: 1 }, internal: { items: 1 } });
  const after = yield* outputs;
  expect(after["shell"]).toStartWith("Script completed\nWall time 1s\nfirst made");
  expect(after["shell"]!.length).toBeLessThan(2500);
  expect(after["agent"]).toContain(long("report"));
  const raw = (yield* payloads).map(({ payload }) => payload);
  expect(raw[5]).not.toContain("event event");
  expect(raw[6]).toContain("event event");
});

const other = "30000000-0000-4000-8000-000000000000";
dbTest(
  "a session whose cleaning would change anything else stays whole and does not stop the others",
  function* () {
    const db = yield* Db;
    const inOther = (record: WireRecord) => {
      const payload = record.payload.replaceAll(session, other);
      return wireRecord(
        "claude",
        record.streamId.replace(session, other),
        record.recordKey,
        payload,
      );
    };
    yield* archive(
      ...claudeSession,
      claudeLine(12, { type: "user" }),
      ...claudeSession.map(inOther),
      // Not JSON, as a line that was cut off while it was written.
      wireRecord("claude", claudeSession[0]!.streamId.replace(session, other), "99", '{"type":"us'),
    );
    const whole = yield* db
      .select({ payload: sourceRecords.payload })
      .from(sourceRecords)
      .where(eq(sourceRecords.conversationKey, session));

    expect(yield* cleanIdle(14)).toMatchObject({ sessions: 1, failed: 1 });
    expect(
      yield* db
        .select({ payload: sourceRecords.payload })
        .from(sourceRecords)
        .where(eq(sourceRecords.conversationKey, session)),
    ).toEqual(whole);
    const cleaned = yield* db
      .select({ key: conversations.conversationKey })
      .from(conversations)
      .where(sql`${conversations.cleanedAt} IS NOT NULL`);
    expect(cleaned.map(({ key }) => key)).toEqual([other]);
  },
  {
    overrides: {
      claude: {
        ...claudeNormalizer,
        // A parser that would show the length of a tool result in the title of the first session.
        normalize: (key, records) => {
          const built = claudeNormalizer.normalize(key, records);
          if (built === null || key !== session) return built;
          return { ...built, title: String(records[2]?.payload.length) };
        },
      },
    },
  },
);
