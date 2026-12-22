import { expect, test } from "bun:test";

import { textOfParts, type MessagePart } from "@aqt/turnstash-core";
import { Effect } from "effect";

import { createBookmark } from "../src/bookmarks.ts";
import { getMessages, getToolOutput, projectKeys } from "../src/conversations.ts";
import { Db } from "../src/db/client.ts";
import {
  conversationMachines,
  conversations,
  machines,
  messages,
  modelRequests,
  toolExecutions,
} from "../src/db/schema.ts";
import { exportMarkdown } from "../src/markdown-export.ts";
import { messageContent, storedPartsOf } from "../src/message-parts.ts";
import { search } from "../src/search.ts";
import { runTest } from "./support.ts";

test("search combines project and role with provider and message date filters", async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const at = new Date("2026-09-21T10:00:00Z");
      const first = crypto.randomUUID();
      const otherProject = crypto.randomUUID();
      const otherProvider = crypto.randomUUID();
      const projectless = crypto.randomUUID();
      yield* db.insert(conversations).values([
        {
          id: first,
          provider: "claude",
          projectKey: "project / one",
          conversationKey: first,
          startedAt: at,
          endedAt: at,
          parserVersion: 1,
        },
        {
          id: otherProject,
          provider: "claude",
          projectKey: "other",
          conversationKey: otherProject,
          startedAt: at,
          endedAt: at,
          parserVersion: 1,
        },
        {
          id: otherProvider,
          provider: "codex",
          projectKey: "project / one",
          conversationKey: otherProvider,
          startedAt: at,
          endedAt: at,
          parserVersion: 1,
        },
        {
          id: projectless,
          provider: "claude",
          conversationKey: projectless,
          startedAt: at,
          endedAt: at,
          parserVersion: 1,
        },
      ]);
      yield* db.insert(messages).values([
        {
          conversationId: first,
          messageKey: "matched / &?#",
          seq: 0,
          role: "assistant",
          createdAt: at,
          parts: [],
          text: "find the compass",
        },
        {
          conversationId: first,
          messageKey: "user",
          seq: 1,
          role: "user",
          createdAt: at,
          parts: [],
          text: "find the compass",
        },
        {
          conversationId: first,
          messageKey: "older",
          seq: 2,
          role: "assistant",
          createdAt: new Date("2026-08-21T10:00:00Z"),
          parts: [],
          text: "find the compass",
        },
        {
          conversationId: otherProject,
          messageKey: "other-project",
          seq: 0,
          role: "assistant",
          createdAt: at,
          parts: [],
          text: "find the compass",
        },
        {
          conversationId: otherProvider,
          messageKey: "other-provider",
          seq: 0,
          role: "assistant",
          createdAt: at,
          parts: [],
          text: "find the compass",
        },
        {
          conversationId: projectless,
          messageKey: "projectless",
          seq: 0,
          role: "assistant",
          createdAt: at,
          parts: [],
          text: "find the compass",
        },
      ]);
      expect((yield* search({ q: "compass" })).hits).toHaveLength(6);
      expect(yield* projectKeys({ provider: "claude" })).toEqual([
        "other",
        "project / one",
        "unknown",
      ]);
      const machineId = crypto.randomUUID();
      yield* db
        .insert(machines)
        .values({ id: machineId, name: "test", os: "linux", arch: "x64", tokenHash: machineId });
      yield* db.insert(conversationMachines).values({ machineId, conversationId: first });
      const sorted = yield* search({ q: "compass", machineId, order: "oldest", limit: 1 });
      expect(sorted.hits.map((hit) => hit.messageKey)).toEqual(["older"]);
      const rest = yield* search({
        q: "compass",
        conversationId: first,
        order: "oldest",
        cursor: sorted.nextCursor ?? "",
      });
      expect(rest.hits.map((hit) => hit.messageKey).toSorted()).toEqual(["matched / &?#", "user"]);
      expect(rest.nextCursor).toBeNull();
      const grouped = yield* search({ q: "compass", group: "session", order: "newest" });
      expect(grouped.hits).toHaveLength(4);
      expect(grouped.hits.map((hit) => hit.messageKey)).not.toContain("older");
      const result = yield* search({
        q: "compass",
        projectKey: "project / one",
        role: "assistant",
        provider: "claude",
        from: "2026-09-21",
        to: "2026-09-21",
      });
      expect(result.hits.map((hit) => hit.messageKey)).toEqual(["matched / &?#"]);
      expect(result.hits[0]?.snippet).toBe("find the <b>compass</b>");
      expect((yield* search({ q: "compass", projectKey: "missing" })).hits).toEqual([]);
      expect(
        (yield* search({ q: "compass", projectKey: "unknown" })).hits.map((hit) => hit.messageKey),
      ).toEqual(["projectless"]);
      expect(
        (yield* search({ q: "compass", role: "user" })).hits.map((hit) => hit.messageKey),
      ).toEqual(["user"]);
    }),
  );
});

test("stable message links seek into a transcript and paginate surrounding context", async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const id = crypto.randomUUID();
      const at = new Date("2026-09-21T10:00:00Z");
      const count = 20;
      const target = "10 / & ? # +";
      const key = (index: number) => (index === 10 ? target : `message-${index}`);
      const parts = (index: number) => {
        if (index === 9) return [{ type: "text" as const }];
        if (index === 11) return [{ type: "thinking" as const }];
        return [{ type: "text" as const, text: key(index) }];
      };
      yield* db.insert(conversations).values({
        id,
        provider: "claude",
        conversationKey: id,
        startedAt: at,
        endedAt: at,
        parserVersion: 1,
      });
      yield* db.insert(messages).values(
        Array.from({ length: count }, (_, index) => ({
          conversationId: id,
          messageKey: key(index),
          seq: index * 3,
          role: "assistant" as const,
          createdAt: at,
          parts: parts(index),
          text: key(index),
        })),
      );
      yield* db.insert(modelRequests).values({
        conversationId: id,
        provider: "claude",
        messageKey: target,
        requestKey: "request",
        modelRaw: "claude-sonnet",
        modelId: "claude-sonnet",
        requestedAt: at,
        inputTokens: 1,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: 0,
        reasoningTokens: 0,
        usageBasis: "reported",
      });
      yield* db.insert(toolExecutions).values({
        conversationId: id,
        messageKey: target,
        toolKey: "tool",
        name: "read",
        output: "compass ".repeat(1000),
        status: "ok",
      });
      const [hit] = (yield* search({ q: "compass", context: 1 })).hits;
      expect(hit?.context).toEqual([
        { seq: 27, role: "assistant", text: "message-9" },
        { seq: 33, role: "assistant", text: "[thinking]" },
      ]);
      const page = yield* getMessages(id, undefined, 6, { message: target });
      expect(page.items.map((message) => message.messageKey)).toEqual(
        Array.from({ length: 6 }, (_, index) => key(7 + index)),
      );
      expect(
        page.items
          .find((message) => message.messageKey === target)
          ?.requests.map((request) => request.requestKey),
      ).toEqual(["request"]);
      expect(page.toolExecutions.map((tool) => tool.toolKey)).toEqual(["tool"]);
      const earlier = yield* getMessages(
        id,
        undefined,
        6,
        page.previousCursor === null ? {} : { before: page.previousCursor },
      );
      const later = yield* getMessages(id, page.nextCursor ?? undefined, 6);
      expect(earlier.items.map((message) => message.seq)).toEqual([3, 6, 9, 12, 15, 18]);
      expect(later.items.map((message) => message.seq)).toEqual([39, 42, 45, 48, 51, 54]);
      expect((yield* getMessages(id, undefined, 6, { message: key(0) })).previousCursor).toBeNull();
      expect(
        (yield* getMessages(id, undefined, 6, { message: key(count - 1) })).nextCursor,
      ).toBeNull();
      expect(
        (yield* getMessages(id, undefined, 1, { message: target })).items.map(
          (message) => message.messageKey,
        ),
      ).toEqual([target]);
      const transcript = yield* getMessages(id, undefined, 3, {
        message: target,
        view: "transcript",
      });
      const [tool] = transcript.toolExecutions;
      expect(tool).toMatchObject({ name: "read", output: null, outputDeferred: true });
      expect((yield* getToolOutput(tool?.id ?? "")).output).toBe("compass ".repeat(1000));
      expect(page.toolExecutions[0]?.output).toBe("compass ".repeat(1000));
      const compact = yield* getMessages(id, undefined, 3, { around: "30", view: "compact" });
      expect(compact.items.map((row) => row.seq)).toEqual([27, 30, 33]);
      expect(compact.items.flatMap((row) => row.requests)).toEqual([]);
      expect(compact.toolExecutions).toMatchObject([
        { name: "read", status: "ok", input: null, output: null },
      ]);
      const tail = yield* getMessages(id, undefined, 3, { tail: "true" });
      expect(tail.items.map((row) => row.seq)).toEqual([51, 54, 57]);
      expect(tail.previousCursor).toBe("51");
      expect(tail.nextCursor).toBeNull();
      const missing = yield* getMessages(id, undefined, 6, { message: "missing" }).pipe(
        Effect.flip,
      );
      expect(missing).toMatchObject({ entity: "message", id: "missing" });
    }),
  );
});

test("parts that borrow their text from the search column read back unchanged everywhere", async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const id = crypto.randomUUID();
      const at = new Date("2026-09-21T10:00:00Z");
      const thinking = `\u{1F9ED} weighing the options ${"carefully ".repeat(10)}`;
      const answer = `The lighthouse \u{1F5FC} answer ${"repeats itself ".repeat(10)}`;
      const input = { command: "ls lighthouse" };
      const parts: ReadonlyArray<MessagePart> = [
        { type: "thinking", text: thinking },
        { type: "text", text: "short" },
        { type: "text", text: answer },
        { type: "text", text: answer },
        { type: "tool_call", toolKey: "tool", name: "shell", input },
      ];
      const tool = {
        toolKey: "tool",
        messageKey: "answer",
        name: "shell",
        input,
        output: null,
        status: "ok" as const,
      };
      const text = [thinking, "short", answer, answer, "shell", input.command].join("\n");
      const stored = storedPartsOf([tool])(
        {
          messageKey: "answer",
          seq: 0,
          role: "assistant",
          createdAt: "2026-09-21T10:00:00.000Z",
          parts,
          text,
        },
        text,
      );
      expect(JSON.stringify(stored)).not.toContain("carefully");
      expect(JSON.stringify(stored)).not.toContain("repeats");
      yield* db.insert(conversations).values({
        id,
        provider: "claude",
        conversationKey: id,
        startedAt: at,
        endedAt: at,
        parserVersion: 1,
      });
      const message = { conversationId: id, role: "assistant" as const, createdAt: at };
      yield* db.insert(messages).values([
        { ...message, messageKey: "answer", seq: 0, parts: stored, text },
        { ...message, messageKey: "compass", seq: 1, parts: [{ type: "text" }], text: "compass" },
      ]);
      yield* db.insert(toolExecutions).values({ ...tool, conversationId: id });

      const [row] = yield* db.select(messageContent).from(messages).orderBy(messages.seq).limit(1);
      expect(row?.body).toBe([thinking, "short", answer, answer].join("\n"));
      const page = yield* getMessages(id, undefined, 10);
      expect(page.items[0]?.parts).toEqual(parts);
      const [hit] = (yield* search({ q: "compass", context: 1 })).hits;
      expect(hit?.context?.[0]?.text).toBe(
        ["[thinking]", "short", answer, answer, "shell"].join("\n"),
      );
      const { markdown } = yield* exportMarkdown(id, { selection: { kind: "conversation" } });
      expect(markdown).toContain(["short", answer, answer].join("\n\n"));
      const bookmark = yield* createBookmark({
        conversationId: id,
        target: { kind: "message", messageKey: "answer" },
      });
      expect(bookmark.excerpt).toBe(["short", answer, answer].join("\n").slice(0, 240));
    }),
  );
});

test("text behind a larger tool output keeps its copy, so reads do not fetch the output twice", async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const id = crypto.randomUUID();
      const at = new Date("2026-09-21T10:00:00Z");
      const output = `\u{1F5FC} ${"log line ".repeat(2_000)}`;
      const note = `The note \u{1F9ED} after the output ${"goes on ".repeat(10)}`;
      const answer = `The longer \u{1F5FC} answer ${"repeats itself ".repeat(2_000)}`;
      const result: MessagePart = { type: "tool_result", toolKey: "unknown", output };
      const partsOf: Record<string, ReadonlyArray<MessagePart>> = {
        note: [result, { type: "text", text: note }],
        answer: [
          result,
          { type: "text", text: note },
          { type: "text", text: answer },
          { type: "text", text: note },
        ],
      };
      yield* db.insert(conversations).values({
        id,
        provider: "claude",
        conversationKey: id,
        startedAt: at,
        endedAt: at,
        parserVersion: 1,
      });
      yield* db.insert(messages).values(
        Object.entries(partsOf).map(([messageKey, parts], seq) => {
          const text = textOfParts(parts);
          const message = { messageKey, seq, role: "tool" as const, parts, text };
          return {
            ...message,
            conversationId: id,
            createdAt: at,
            parts: storedPartsOf([])({ ...message, createdAt: at.toISOString() }, text),
          };
        }),
      );

      const rows = yield* db.select(messageContent).from(messages).orderBy(messages.seq);
      expect(rows.map((row) => row.body)).toEqual([null, [output, note, answer, note].join("\n")]);
      expect(JSON.stringify(rows[1]?.parts)).not.toContain("repeats");
      const page = yield* getMessages(id, undefined, 10);
      expect(page.items.map((item) => item.parts)).toEqual(Object.values(partsOf));
      const bookmark = yield* createBookmark({
        conversationId: id,
        target: { kind: "message", messageKey: "note" },
      });
      expect(bookmark.excerpt).toBe(note);
    }),
  );
});

test("tool output is found on the message that made the call, and only without a role or as a tool match", async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const id = crypto.randomUUID();
      const at = new Date("2026-09-21T10:00:00Z");
      yield* db.insert(conversations).values({
        id,
        provider: "claude",
        conversationKey: id,
        startedAt: at,
        endedAt: at,
        parserVersion: 1,
      });
      yield* db.insert(messages).values({
        conversationId: id,
        messageKey: "caller",
        seq: 0,
        role: "assistant",
        createdAt: at,
        parts: [],
        text: "run the build",
      });
      yield* db.insert(toolExecutions).values([
        {
          conversationId: id,
          messageKey: "caller",
          toolKey: "first",
          name: "shell",
          output: "lighthouse failed to compile",
          status: "error",
        },
        {
          conversationId: id,
          messageKey: "caller",
          toolKey: "second",
          name: "shell",
          output: "lighthouse compiled",
          status: "ok",
        },
      ]);
      const hits = (yield* search({ q: "lighthouse" })).hits;
      expect(hits.map((hit) => [hit.messageKey, hit.role])).toEqual([["caller", "tool"]]);
      expect(hits[0]?.snippet).toContain("<b>lighthouse</b>");
      expect((yield* search({ q: "lighthouse", role: "tool" })).hits).toHaveLength(1);
      expect((yield* search({ q: "lighthouse", role: "assistant" })).hits).toEqual([]);
    }),
  );
});

test("the search limit counts messages, so several matching calls of one message leave room for another", async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const id = crypto.randomUUID();
      const at = new Date("2026-09-21T10:00:00Z");
      yield* db.insert(conversations).values({
        id,
        provider: "claude",
        conversationKey: id,
        startedAt: at,
        endedAt: at,
        parserVersion: 1,
      });
      yield* db.insert(messages).values(
        ["parallel", "single"].map((messageKey, seq) => ({
          conversationId: id,
          messageKey,
          seq,
          role: "assistant" as const,
          createdAt: at,
          parts: [],
          text: "run the build",
        })),
      );
      const call = (messageKey: string, toolKey: string, output: string) => ({
        conversationId: id,
        messageKey,
        toolKey,
        name: "shell",
        output,
        status: "ok" as const,
      });
      yield* db
        .insert(toolExecutions)
        .values([
          call("parallel", "first", "lighthouse lighthouse"),
          call("parallel", "second", "lighthouse lighthouse failed"),
          call("single", "third", "lighthouse compiled after a long wait for the remote builders"),
        ]);
      const hits = (yield* search({ q: "lighthouse", limit: 2 })).hits;
      expect(hits.map((hit) => hit.messageKey)).toEqual(["parallel", "single"]);
    }),
  );
});

const keysFor = (q: string) =>
  search({ q }).pipe(Effect.map((result) => result.hits.map((hit) => hit.messageKey).toSorted()));

test("a word of an identifier finds it in message text and tool output, and the identifier matches only itself", async () => {
  await runTest(
    Effect.gen(function* () {
      const db = yield* Db;
      const id = crypto.randomUUID();
      const at = new Date("2026-09-21T10:00:00Z");
      yield* db.insert(conversations).values({
        id,
        provider: "claude",
        conversationKey: id,
        startedAt: at,
        endedAt: at,
        parserVersion: 1,
      });
      yield* db.insert(messages).values([
        {
          conversationId: id,
          messageKey: "identifier",
          seq: 0,
          role: "assistant",
          createdAt: at,
          parts: [],
          text: "call normalizeConversation next",
        },
        {
          conversationId: id,
          messageKey: "prose",
          seq: 1,
          role: "assistant",
          createdAt: at,
          parts: [],
          text: "normalize every conversation",
        },
      ]);
      yield* db.insert(toolExecutions).values({
        conversationId: id,
        messageKey: "prose",
        toolKey: "query",
        name: "shell",
        output: "relation source_records does not exist",
        status: "error",
      });
      expect(yield* keysFor("normalize")).toEqual(["identifier", "prose"]);
      expect(yield* keysFor("normalizeConversation")).toEqual(["identifier"]);
      expect(yield* keysFor("records")).toEqual(["prose"]);
    }),
  );
});
