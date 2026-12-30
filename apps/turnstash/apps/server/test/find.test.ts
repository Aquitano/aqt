import { expect } from "bun:test";

import { findLimits, type FindResult, readLimits } from "@aqt/turnstash-api";
import { eq } from "drizzle-orm";
import { Effect, type Schema } from "effect";

import { Db } from "../src/db/client.ts";
import {
  commitLinks,
  commits,
  conversationMachines,
  conversations,
  machines,
  messages,
  t3Runs,
  t3Threads,
} from "../src/db/schema.ts";
import { find } from "../src/find.ts";
import { readSession } from "../src/transcript.ts";
import { workOnce } from "../src/worker.ts";
import { cases, type EvalSession, sessions } from "./find-cases.ts";
import {
  dbTest,
  ingest,
  insertConversation,
  insertConversations,
  insertMachines,
  insertMessages,
  insertTools,
  machineA,
  wireRecord,
} from "./support.ts";

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const whole = [{ type: "text" as const }];
const callPart = (index: number) => ({
  type: "tool_call" as const,
  toolKey: `call-${index}`,
  name: "Bash",
});

const resultOf = (toolKey: string) => ({
  messageKey: toolKey,
  role: "tool" as const,
  parts: [{ type: "tool_result" as const, toolKey, output: null }],
});

const seed = Effect.fn("test.seedSessions")(function* (list: ReadonlyArray<EvalSession>) {
  const start = Date.parse("2026-09-21T10:00:00Z");
  const ids = new Map(list.map(({ name }) => [name, crypto.randomUUID()]));
  yield* insertConversations(
    ...list.map(({ name, parent, forkOf, project, says }, index) => ({
      id: ids.get(name) ?? "",
      conversationKey: name,
      parentId: ids.get(parent ?? "") ?? null,
      projectPath: project ?? null,
      startedAt: new Date(
        start + 60_000 * (forkOf === undefined ? index : list.findIndex((s) => s.name === forkOf)),
      ),
      messageCount: says.length,
    })),
  );
  for (const { name, says } of list) {
    const id = ids.get(name) ?? "";
    yield* insertMessages(
      id,
      says
        .flatMap(({ user, reply, command }, index) => [
          ...(user === undefined
            ? []
            : [{ messageKey: `user-${index}`, role: "user" as const, text: user, parts: whole }]),
          ...(reply === undefined
            ? []
            : [{ messageKey: `reply-${index}`, text: reply, parts: whole }]),
          ...(command === undefined
            ? []
            : [{ messageKey: `call-${index}`, text: command, parts: [callPart(index)] }]),
        ])
        .map((row, seq) => ({ ...row, seq })),
    );
    const calls = says.flatMap(({ command, failed, output }, index) =>
      command === undefined
        ? []
        : [
            {
              messageKey: `call-${index}`,
              toolKey: `call-${index}`,
              name: "Bash",
              input: { command },
              output: failed ?? output ?? null,
              status: failed === undefined ? ("ok" as const) : ("error" as const),
            },
          ],
    );
    if (calls.length > 0) yield* insertTools(id, calls);
  }
  return new Map<string, string>([...ids].map(([name, id]) => [id, name]));
});

// Made-up sessions, no model and about a second, so a change that ranks worse fails every test run.
dbTest("find ranks the session that answers the question first", function* () {
  const names = yield* seed(sessions);
  const failures: Array<object> = [];
  for (const { id, query, filter, session, within = 1, source, absent = [] } of cases) {
    const { hits } = yield* find({ query, ...filter });
    const order = hits.map((hit) => names.get(hit.session) ?? "");
    const rank = order.indexOf(session ?? "") + 1;
    const passed =
      (session === undefined || (rank > 0 && rank <= within)) &&
      (source === undefined || hits[rank - 1]?.source === source) &&
      absent.every((name) => !order.includes(name));
    if (!passed) failures.push({ id, order, sources: hits.map((hit) => hit.source) });
  }
  expect(failures).toEqual([]);
});

dbTest("a hit carries what an agent needs to judge it, within the size limit", function* () {
  const db = yield* Db;
  yield* insertMachines;
  yield* db.update(machines).set({ lastSeenAt: new Date() });
  yield* db
    .update(machines)
    .set({ lastSeenAt: new Date("2026-09-01T00:00:00Z") })
    .where(eq(machines.name, "b"));
  const long = "lighthouse 🗼 “quoted”\n".repeat(400);
  const ids = Array.from({ length: 12 }, () => crypto.randomUUID());
  yield* insertConversations(
    ...ids.map((id, i) => ({
      id,
      conversationKey: `key-${i}`,
      projectPath: "~/code/lamp",
      startedAt: new Date(Date.parse("2026-09-21T10:00:00Z") + i),
    })),
  );
  for (const id of ids)
    yield* insertMessages(id, [
      { role: "user", text: "<command-name>/clear</command-name>", parts: [{ type: "text" }] },
      { role: "user", text: "Fix the lamp", parts: [{ type: "text" }] },
      { text: long, parts: [{ type: "text" }] },
      {
        text: "The bulb was loose.",
        parts: [{ type: "text" }],
        createdAt: new Date("2026-09-21T12:00:00Z"),
      },
      // A Claude Code subagent's messages follow the main thread's and were written earlier.
      { text: "Subagent report.", parts: [{ type: "text" }] },
    ]);
  const id = ids[0] ?? "";
  yield* db.insert(conversationMachines).values({ machineId: machineA, conversationId: id });
  const commit = { repo: "lamp", sha: "0123456789abcdef" };
  const at = new Date("2026-09-21T10:00:00Z");
  yield* db.insert(commits).values({
    ...commit,
    parents: [],
    authoredAt: at,
    committedAt: at,
    subject: "fix: tighten the bulb",
    ref: "main",
    onDefaultBranch: true,
  });
  yield* db.insert(commitLinks).values({ ...commit, conversationId: id });
  const url = "https://example.com/lamp/pull/7";
  yield* db.insert(t3Threads).values({
    machineId: machineA,
    id: "thread",
    pullRequests: [url],
    createdAt: at,
    updatedAt: at,
  });
  yield* db.insert(t3Runs).values({
    machineId: machineA,
    id: "run",
    threadId: "thread",
    ordinal: 1,
    status: "completed",
    requestedAt: at,
    attempts: 1,
    nativeSessionId: "key-0",
  });

  const all = yield* find({ query: "lighthouse", limit: 99 });
  expect(all.hits).toHaveLength(findLimits.sessions);
  expect(bytesOf(all)).toBeLessThanOrEqual(findLimits.bytes);
  expect(all.hits.every((hit) => hit.excerpt.length > 50)).toBe(true);
  expect(all.staleMachines.map(({ name }) => name)).toEqual(["b"]);

  const one: FindResult = yield* find({ query: "lighthouse", machine: "A", since: "2026-09-01" });
  expect(one.hits).toMatchObject([
    {
      session: id,
      position: 2,
      project: "~/code/lamp",
      machines: ["a"],
      request: "Fix the lamp",
      source: "reply",
      outcome: "The bulb was loose.",
      commits: ["01234567 fix: tighten the bulb"],
      pullRequests: [url],
    },
  ]);
  const unknown = yield* find({ query: "lighthouse", machine: "c" }).pipe(Effect.flip);
  expect(unknown.message).toBe("No machine is named c. Use one of: a, b.");
  expect((yield* find({ query: "lighthouse", since: "2026-10-01" })).hits).toEqual([]);
  expect((yield* find({ query: "\" ? ' \\ (" })).hits).toEqual([]);
});

dbTest("many matching commands hide neither the other sessions nor the reply", function* () {
  const [long = "", short = ""] = yield* insertConversations(
    {},
    { startedAt: new Date("2026-09-20T10:00:00Z") },
  );
  const asked = { role: "user" as const, text: "Look at the harbour", parts: whole };
  yield* insertMessages(long, [
    asked,
    // Shorter than the reply, so each of them has the higher score before commands are weighed down.
    ...Array.from({ length: 600 }, () => ({ text: "anchor chain", parts: [callPart(0)] })),
    { text: "anchor chain secured", parts: whole },
  ]);
  yield* insertMessages(short, [
    asked,
    { text: "After the storm the anchor was moved to the other pier", parts: whole },
  ]);
  const { hits } = yield* find({ query: "anchor chain" });
  expect(hits.map((hit) => [hit.session, hit.excerpt])).toEqual([
    [long, "anchor chain secured"],
    [short, "After the storm the anchor was moved to the other pier"],
  ]);
});

dbTest("sessions that start together share a hit only as forks in Claude Code", function* () {
  const ids = yield* insertConversations({ provider: "cursor" }, { provider: "cursor" });
  for (const id of ids)
    yield* insertMessages(id ?? "", [{ role: "user", text: "Raise the flag", parts: whole }]);
  expect((yield* find({ query: "flag" })).hits).toHaveLength(2);
});

dbTest("every excerpt shows its match when ten hits share the space", function* () {
  const wide = "灯".repeat(600);
  const start = Date.parse("2026-09-21T10:00:00Z");
  const ids = Array.from({ length: 10 }, () => crypto.randomUUID());
  yield* insertConversations(
    ...ids.map((id, index) => ({ id, conversationKey: id, startedAt: new Date(start + index) })),
  );
  for (const id of ids)
    yield* insertMessages(id, [
      { role: "user", text: wide, parts: whole },
      { text: `${wide} compass ${wide}`, parts: whole },
    ]);
  const result = yield* find({ query: "compass", limit: 10 });
  expect(result.hits).toHaveLength(10);
  expect(result.hits.filter((hit) => !hit.excerpt.includes("compass"))).toEqual([]);
  expect(bytesOf(result)).toBeLessThanOrEqual(findLimits.bytes);
});

dbTest("read starts at how the session ended, not at its last reply", function* () {
  const id = yield* insertConversation();
  const start = Date.parse("2026-09-21T10:00:00Z");
  yield* insertMessages(id, [
    { role: "user", text: "Build the lamp", parts: whole, createdAt: new Date(start + 1) },
    { text: "Building.", parts: whole, createdAt: new Date(start + 3) },
    {
      messageKey: "build",
      text: "lamp build",
      parts: [callPart(0)],
      createdAt: new Date(start + 4),
    },
    // A Claude Code subagent's message follows the main thread's and was written earlier.
    { text: "Subagent report.", parts: whole, createdAt: new Date(start + 2) },
  ]);
  yield* insertTools(id, [
    { messageKey: "build", name: "Bash", output: "EBULB: no glass", status: "error" },
  ]);
  const { items } = yield* readSession(id, {});
  expect(items.at(-1)?.text).toContain("[failed output] EBULB: no glass");
});

dbTest("read shows a result whose call is missing, and any other only with its call", function* () {
  const id = yield* insertConversation();
  yield* insertMessages(id, [
    { messageKey: "call", text: "lamp on", parts: [callPart(0)] },
    resultOf("call-0"),
    resultOf("orphan"),
  ]);
  yield* insertTools(id, [
    { messageKey: "call", toolKey: "call-0", output: "The lamp is on" },
    { messageKey: "orphan", toolKey: "orphan", output: "The fuse is out" },
  ]);
  const { items } = yield* readSession(id, {});
  expect(items.map((item) => item.position)).toEqual([0, 2]);
  expect(items[0]?.text).toContain("The lamp is on");
  expect(items[1]?.text).toContain("The fuse is out");
});

dbTest("read pages through a session without an empty page or a lost character", function* () {
  const id = yield* insertConversation({ title: "Lamp" });
  const long = "ж🗼".repeat(30_000);
  yield* insertMessages(id, [
    { role: "system", text: "", parts: [{ type: "text", text: "system prompt" }] },
    ...Array.from({ length: 60 }, (_, index) => ({
      messageKey: `m-${index}`,
      seq: 10 + index * 2,
      text: index === 30 ? long : `message ${index}`,
      parts: [{ type: "text" as const }],
      createdAt: new Date(Date.parse("2026-09-21T10:00:00Z") + index),
    })),
  ]);
  yield* insertTools(id, [
    {
      messageKey: "m-31",
      name: "Bash",
      input: { command: "lamp on" },
      output: "burnt",
      status: "error",
    },
  ]);
  const positions = (query: Parameters<typeof readSession>[1]) =>
    Effect.map(readSession(id, query), ({ items, previous, next }) => [
      items[0]?.position,
      items.length,
      previous,
      next,
    ]);
  expect(yield* positions({})).toEqual([110, 10, 110, null]);
  expect(yield* positions({ before: 110, limit: 5 })).toEqual([100, 5, 100, 108]);
  expect(yield* positions({ position: 21, limit: 5 })).toEqual([18, 5, 18, 26]);
  expect(yield* positions({ after: 9, limit: 2 })).toEqual([10, 2, null, 12]);
  expect(yield* positions({ before: 0, limit: 2 })).toEqual([10, 2, null, 12]);
  expect(yield* positions({ after: 9_999, limit: 2 })).toEqual([126, 2, 126, null]);

  const wide = yield* readSession(id, { limit: 500 });
  expect(wide.items).toHaveLength(readLimits.items);
  expect(bytesOf(wide)).toBeLessThanOrEqual(readLimits.bytes);
  const call = wide.items.find((item) => item.position === 72);
  expect(call?.text).toBe("message 31\n[command] Bash command: lamp on\n[failed output] burnt");

  let text = "";
  for (let textOffset: number | undefined = 0; textOffset !== undefined;) {
    const page: Effect.Success<ReturnType<typeof readSession>> = yield* readSession(id, {
      position: 70,
      textOffset,
    });
    expect(bytesOf(page)).toBeLessThanOrEqual(readLimits.bytes);
    text += page.items[0]?.text ?? "";
    textOffset = page.items[0]?.nextOffset;
  }
  expect(text).toBe(long);
});

dbTest(
  "approval reviews, system prompts and earlier lookups are archived but not searched",
  function* () {
    const db = yield* Db;
    const rollout = (id: string, texts: ReadonlyArray<object>) =>
      [{ type: "session_meta", payload: { id, cwd: "/work" } }, ...texts].map((line, index) =>
        wireRecord(
          "codex",
          `fixture/jsonl/sessions/2026/09/21/rollout-2026-09-21T10-00-00-${id}.jsonl`,
          String(index),
          JSON.stringify({ timestamp: "2026-09-21T10:00:00.000Z", ...line }),
        ),
      );
    const said = (role: string, text: string) => ({
      type: "response_item",
      payload: { type: "message", role, content: [{ type: "input_text", text }] },
    });
    const call = (name: string, input: Schema.JsonObject) => ({
      type: "response_item",
      payload: {
        type: "function_call",
        name,
        call_id: crypto.randomUUID(),
        arguments: JSON.stringify(input),
      },
    });
    const review = "00000000-0000-7000-0000-000000000001";
    const real = "00000000-0000-7000-0000-000000000002";
    yield* ingest([
      ...rollout(review, [
        said("user", "The following is the Codex agent history to assess: fix the periscope"),
        said("assistant", "The periscope change is allowed"),
      ]),
      ...rollout(real, [
        said("developer", "Always polish the periscope"),
        said("user", "Fix the lamp"),
        call("mcp__turnstash__find", { query: "periscope" }),
        call("shell", { command: ["bash", "-lc", "turnstash find 'periscope'"] }),
        call("shell", { command: ["bash", "-lc", "lamp on"] }),
        call("write_file", { path: "guide.md", content: "Run turnstash find for the barometer" }),
      ]),
    ]);
    yield* workOnce();
    expect((yield* find({ query: "periscope" })).hits).toEqual([]);
    expect((yield* find({ query: "lamp" })).hits).toHaveLength(1);
    expect((yield* find({ query: "barometer" })).hits).toHaveLength(1);
    const [stored] = yield* db
      .select({ parts: messages.parts })
      .from(messages)
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(eq(conversations.conversationKey, review))
      .orderBy(messages.seq)
      .limit(1);
    expect(JSON.stringify(stored)).toContain("fix the periscope");
  },
);
