import { expect, test } from "bun:test";
import { join } from "node:path";

import { streamIdOf, type JsonFileSource, type SourceRecordRow } from "@aqt/turnstash-core";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Option } from "effect";

import { copilotNormalizer, copilotSource } from "../src/copilot/index.ts";
import { readVscodeChat } from "../src/copilot/vscode.ts";
import { discover, withFiles } from "./support.ts";

const request = {
  requestId: "request-1",
  message: { text: "Explain this function" },
  timestamp: Date.parse("2026-06-01T10:01:00Z"),
  modelId: "copilot/claude-haiku-4.5",
  agent: { extensionId: { value: "GitHub.copilot-chat" }, extensionVersion: "0.35.2" },
  response: [
    { kind: "thinking", value: "I should read the function." },
    {
      kind: "toolInvocationSerialized",
      toolCallId: "call-1",
      toolId: "copilot_readFile",
      invocationMessage: { value: "Reading main.ts" },
      isComplete: true,
    },
    { value: "The function returns a greeting." },
  ],
};
const session = {
  sessionId: "session-1",
  creationDate: Date.parse("2026-06-01T10:00:00Z"),
  lastMessageDate: Date.parse("2026-06-01T10:02:00Z"),
  responderUsername: "GitHub Copilot",
  customTitle: "Explain the greeting",
  requests: [request],
};

const withChat = (
  name: string,
  content: string,
  check: (source: JsonFileSource) => Promise<void>,
  others: Readonly<Record<string, string>> = {},
) =>
  withFiles(
    {
      "workspace/workspace.json": JSON.stringify({ folder: "file:///work/demo" }),
      [`workspace/chatSessions/${name}`]: content,
      ...others,
    },
    (path) =>
      check({
        kind: "json",
        root: { path, label: "copilot-vscode-chats" },
        relativePath: `workspace/chatSessions/${name}`,
      }),
  );

const read = async (source: JsonFileSource): Promise<ReadonlyArray<SourceRecordRow>> => {
  const records = await Effect.runPromise(
    readVscodeChat(streamIdOf(source), join(source.root.path, source.relativePath)).pipe(
      Effect.provide(BunServices.layer),
    ),
  );
  return records.map((record) => ({ ...record, observedAt: "2026-06-02T10:00:00.000Z" }));
};

test("discovers saved chats without importing editor state or unrelated files", () =>
  withChat(
    "session-1.json",
    JSON.stringify(session),
    async (source) => {
      const descriptors = await discover(copilotSource, source.root);
      expect(descriptors).toEqual(
        ["session-1.json", "session-2.jsonl"].map((name) => ({
          ...source,
          relativePath: `workspace/chatSessions/${name}`,
          readRecords: readVscodeChat,
        })),
      );
    },
    {
      "workspace/chatEditingSessions/session-1/state.json": "{}",
      "workspace/other.json": "{}",
      "workspace/chatSessions/nested/ignored.json": "{}",
      "workspace/chatSessions/session-2.jsonl": "{}",
    },
  ));

test("extracts large saved snapshots into small turns and preserves the transcript", () =>
  withChat(
    "session-1.json",
    JSON.stringify({
      ...session,
      requests: [
        { ...request, result: { metadata: { renderedUserMessage: "x".repeat(9 * 1024 * 1024) } } },
      ],
    }),
    async (source) => {
      const records = await read(source);
      expect(records).toHaveLength(2);
      expect(records.every((record) => record.payload.length < 2000)).toBe(true);
      expect(
        Option.getOrNull(
          copilotNormalizer.conversationKeyOf(streamIdOf(source), records[0]?.payload ?? ""),
        ),
      ).toBe("vscode:session-1");
      const conversation = copilotNormalizer.normalize("vscode:session-1", records);
      expect(conversation?.title).toBe("Explain the greeting");
      expect(conversation?.projectPath).toBe("file:///work/demo");
      expect(conversation?.clientVersion).toBe("0.35.2");
      expect(conversation?.startedAt).toBe("2026-06-01T10:00:00.000Z");
      expect(conversation?.endedAt).toBe("2026-06-01T10:02:00.000Z");
      expect(conversation?.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
      expect(conversation?.messages[0]?.text).toBe(request.message.text);
      expect(conversation?.messages[1]?.parts).toContainEqual({
        type: "text",
        text: "The function returns a greeting.",
      });
      expect(conversation?.messages[1]?.parts).toContainEqual({
        type: "thinking",
        text: "I should read the function.",
      });
      expect(conversation?.toolExecutions[0]?.name).toBe("copilot_readFile");
      expect(conversation?.requests).toEqual([]);
    },
  ));

test("a tool call a response lists twice is kept once, with both summaries", () =>
  withChat(
    "session-1.json",
    JSON.stringify({
      ...session,
      requests: [
        {
          ...request,
          response: [
            ...request.response.slice(0, 2),
            {
              kind: "toolInvocationSerialized",
              toolCallId: "call-1",
              toolId: "vscode_readFile_internal",
              invocationMessage: { value: "Reading main.ts, lines 1 to 40" },
            },
            ...request.response.slice(2),
          ],
        },
      ],
    }),
    async (source) => {
      const conversation = copilotNormalizer.normalize("vscode:session-1", await read(source));
      expect(conversation?.toolExecutions.map((tool) => [tool.toolKey, tool.name])).toEqual([
        ["tool:request-1:call-1", "copilot_readFile"],
      ]);
      const parts = conversation?.messages[1]?.parts ?? [];
      expect(parts.filter((part) => part.type === "tool_call")).toHaveLength(1);
      expect(parts).toContainEqual({ type: "text", text: "Reading main.ts, lines 1 to 40" });
    },
  ));

test("replays JSONL initial state, nested replacements and array appends", () => {
  const journal =
    [
      { kind: 0, v: { ...session, requests: [] } },
      { kind: 2, k: "requests", v: [{ ...request, response: [] }] },
      { kind: 1, k: ["requests", 0, "message", "text"], v: "Updated question" },
      { kind: 2, k: ["requests", 0, "response"], v: request.response },
      {
        kind: 2,
        k: ["requests", 0, "response"],
        i: 2,
        v: [
          { value: "Updated answer after rewind." },
          { kind: "textEditGroup", value: { edits: [{ text: "editor content" }] } },
        ],
      },
      { kind: 2, k: ["requests", 0, "response"], i: 3 },
      { kind: 1, k: ["requests", 0, "temporary"], v: true },
      { kind: 1, k: ["requests", 0, "temporary"] },
      { kind: 1, k: ["customTitle"], v: "Temporary title" },
      { kind: 3, k: ["customTitle"] },
      { kind: 1, k: ["customTitle"], v: "Updated title" },
    ]
      .map((op) => JSON.stringify(op))
      .join("\n") + "\n";
  return withChat("session-1.jsonl", journal, async (source) => {
    const records = await read(source);
    const conversation = copilotNormalizer.normalize("vscode:session-1", records);
    expect(conversation?.title).toBe("Updated title");
    expect(conversation?.messages[0]?.text).toBe("Updated question");
    expect(conversation?.messages[1]?.text).toContain("Updated answer after rewind.");
    const emptyHeader = records[0];
    if (emptyHeader === undefined) throw new Error("expected header");
    expect(
      copilotNormalizer.normalize("vscode:session-1", [
        ...records,
        {
          ...emptyHeader,
          payload: JSON.stringify({ ...session, type: "vscode.session", requestIds: [] }),
          observedAt: "2026-06-03T10:00:00.000Z",
        },
      ]),
    ).toBeNull();
  });
});

test("ignores empty sessions and other chat extensions", async () => {
  await withChat("empty.json", JSON.stringify({ ...session, requests: [] }), async (source) => {
    expect(copilotNormalizer.normalize("vscode:empty", await read(source))).toBeNull();
  });
  await withChat(
    "other.json",
    JSON.stringify({
      ...session,
      responderUsername: "Other assistant",
      requests: [{ ...request, agent: { extensionId: "other.chat" } }],
    }),
    async (source) => {
      expect(await read(source)).toEqual([]);
    },
  );
});
