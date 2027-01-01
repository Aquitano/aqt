import { expect } from "bun:test";

import { textOfParts, type MessagePart } from "@aqt/turnstash-core";
import { Effect } from "effect";

import { createBookmark } from "../src/bookmarks.ts";
import { getMessages, getToolOutput, projectKeys } from "../src/conversations.ts";
import { Db } from "../src/db/client.ts";
import { conversationMachines, messages, type StoredPart } from "../src/db/schema.ts";
import { exportMarkdown } from "../src/markdown-export.ts";
import { messageContent, storedPartsOf } from "../src/message-parts.ts";
import { search } from "../src/search.ts";
import {
  dbTest,
  insertConversation,
  insertConversations,
  insertMachines,
  insertMessages,
  insertRequests,
  insertTools,
  machineA,
} from "./support.ts";

const at = new Date("2026-09-21T10:00:00Z");
const hitsOf = (filter: Parameters<typeof search>[0]) =>
  Effect.map(search(filter), ({ hits }) => hits.map((hit) => hit.messageKey).toSorted());

dbTest("search combines project and role with provider and message date filters", function* () {
  const db = yield* Db;
  const [first = "", ...others] = yield* insertConversations(
    { projectKey: "project / one" },
    { projectKey: "other" },
    { projectKey: "project / one", provider: "codex" },
    {},
  );
  const text = "find the compass";
  yield* insertMessages(first, [
    { messageKey: "matched / &?#", text },
    { messageKey: "user", role: "user", text },
    { messageKey: "older", createdAt: new Date("2026-08-21T10:00:00Z"), text },
  ]);
  for (const [index, messageKey] of ["other-project", "other-provider", "projectless"].entries())
    yield* insertMessages(others[index]!, [{ messageKey, text }]);
  expect(yield* hitsOf({ q: "compass" })).toHaveLength(6);
  expect(yield* projectKeys({ provider: "claude" })).toEqual(["other", "project / one", "unknown"]);
  yield* insertMachines;
  yield* db.insert(conversationMachines).values({ machineId: machineA, conversationId: first });
  const sorted = yield* search({ q: "compass", machineId: machineA, order: "oldest", limit: 1 });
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
  expect(yield* hitsOf({ q: "compass", projectKey: "missing" })).toEqual([]);
  expect(yield* hitsOf({ q: "compass", projectKey: "unknown" })).toEqual(["projectless"]);
  expect(yield* hitsOf({ q: "compass", role: "user" })).toEqual(["user"]);
});

dbTest(
  "stable message links seek into a transcript and paginate surrounding context",
  function* () {
    const id = yield* insertConversation();
    const count = 20;
    const target = "10 / & ? # +";
    const key = (index: number) => (index === 10 ? target : `message-${index}`);
    const parts = (index: number): ReadonlyArray<StoredPart> => {
      if (index === 9) return [{ type: "text" }];
      if (index === 11) return [{ type: "thinking" }];
      return [{ type: "text", text: key(index) }];
    };
    yield* insertMessages(
      id,
      Array.from({ length: count }, (_, index) => ({
        messageKey: key(index),
        seq: index * 3,
        parts: parts(index),
        text: key(index),
      })),
    );
    yield* insertRequests(id, [{ messageKey: target, requestKey: "request" }]);
    const output = "compass ".repeat(1000);
    yield* insertTools(id, [
      { messageKey: target, toolKey: "tool", name: "read", output, status: "error" },
    ]);
    const [hit] = (yield* search({ q: "compass", context: 1 })).hits;
    expect(hit?.context).toEqual([
      { seq: 27, role: "assistant", text: "message-9" },
      { seq: 33, role: "assistant", text: "[thinking]" },
    ]);
    const page = yield* getMessages(id, undefined, 6, { message: target });
    expect(page.items.map((message) => message.messageKey)).toEqual(
      Array.from({ length: 6 }, (_, index) => key(7 + index)),
    );
    expect(page.items.find((message) => message.messageKey === target)?.requests).toMatchObject([
      { requestKey: "request" },
    ]);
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
    expect((yield* getToolOutput(tool?.id ?? "")).output).toBe(output);
    expect(page.toolExecutions[0]?.output).toBe(output);
    const compact = yield* getMessages(id, undefined, 3, { around: "30", view: "compact" });
    expect(compact.items.map((row) => row.seq)).toEqual([27, 30, 33]);
    expect(compact.items.flatMap((row) => row.requests)).toEqual([]);
    expect(compact.toolExecutions).toMatchObject([
      { name: "read", status: "error", input: null, output: null },
    ]);
    const tail = yield* getMessages(id, undefined, 3, { tail: "true" });
    expect(tail.items.map((row) => row.seq)).toEqual([51, 54, 57]);
    expect(tail.previousCursor).toBe("51");
    expect(tail.nextCursor).toBeNull();
    const missing = yield* getMessages(id, undefined, 6, { message: "missing" }).pipe(Effect.flip);
    expect(missing).toMatchObject({ entity: "message", id: "missing" });
  },
);

dbTest(
  "parts that borrow their text from the search column read back unchanged everywhere",
  function* () {
    const db = yield* Db;
    const id = yield* insertConversation();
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
        createdAt: at.toISOString(),
        parts,
        text,
      },
      text,
    );
    expect(JSON.stringify(stored)).not.toContain("carefully");
    expect(JSON.stringify(stored)).not.toContain("repeats");
    yield* insertMessages(id, [
      { messageKey: "answer", parts: stored, text },
      { messageKey: "compass", parts: [{ type: "text" }], text: "compass" },
    ]);
    yield* insertTools(id, [tool]);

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
  },
);

dbTest(
  "text behind a larger tool output keeps its copy, so reads do not fetch the output twice",
  function* () {
    const db = yield* Db;
    const id = yield* insertConversation();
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
    yield* insertMessages(
      id,
      Object.entries(partsOf).map(([messageKey, parts], seq) => {
        const message = { messageKey, seq, role: "tool" as const, parts, text: textOfParts(parts) };
        const store = storedPartsOf([]);
        return {
          ...message,
          parts: store({ ...message, createdAt: at.toISOString() }, message.text),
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
  },
);

dbTest(
  "failed output is found on the message that made the call, and only without a role or as a tool match",
  function* () {
    const id = yield* insertConversation();
    const messageKey = "caller";
    yield* insertMessages(id, [{ messageKey, text: "run the build" }]);
    yield* insertTools(id, [
      { messageKey, output: "lighthouse failed to compile", status: "error" },
      { messageKey, output: "lighthouse and harbour compiled" },
    ]);
    expect(yield* hitsOf({ q: "harbour" })).toEqual([]);
    const hits = (yield* search({ q: "lighthouse" })).hits;
    expect(hits.map((hit) => [hit.messageKey, hit.role])).toEqual([["caller", "tool"]]);
    expect(hits[0]?.snippet).toContain("<b>lighthouse</b>");
    expect(yield* hitsOf({ q: "lighthouse", role: "tool" })).toEqual(["caller"]);
    expect(yield* hitsOf({ q: "lighthouse", role: "assistant" })).toEqual([]);
  },
);

dbTest(
  "the search limit counts messages, so several matching calls of one message leave room for another",
  function* () {
    const id = yield* insertConversation();
    yield* insertMessages(id, [{ messageKey: "parallel" }, { messageKey: "single" }]);
    yield* insertTools(id, [
      { messageKey: "parallel", output: "lighthouse lighthouse", status: "error" },
      { messageKey: "parallel", output: "lighthouse lighthouse failed", status: "error" },
      {
        messageKey: "single",
        output: "lighthouse compiled after a long wait for the remote builders",
        status: "error",
      },
    ]);
    expect(yield* hitsOf({ q: "lighthouse", limit: 2 })).toEqual(["parallel", "single"]);
  },
);

dbTest(
  "a word of an identifier finds it in message text and tool output, and the identifier matches only itself",
  function* () {
    const id = yield* insertConversation();
    yield* insertMessages(id, [
      { messageKey: "identifier", text: "call normalizeConversation next" },
      { messageKey: "prose", text: "normalize every conversation" },
    ]);
    yield* insertTools(id, [
      { messageKey: "prose", output: "relation source_records does not exist", status: "error" },
    ]);
    expect(yield* hitsOf({ q: "normalize" })).toEqual(["identifier", "prose"]);
    expect(yield* hitsOf({ q: "normalizeConversation" })).toEqual(["identifier"]);
    expect(yield* hitsOf({ q: "records" })).toEqual(["prose"]);
  },
);
