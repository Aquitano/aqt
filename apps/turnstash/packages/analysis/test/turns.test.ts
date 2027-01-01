import {
  emptyUsage,
  type NormalizedConversation,
  type NormalizedMessage,
} from "@aqt/turnstash-core";
import type { Schema } from "effect";
import { expect, test } from "vite-plus/test";

import { analyzeConversation } from "../src/turns.ts";

const at = (second: number) => `2026-09-21T09:00:${String(second).padStart(2, "0")}.000Z`;
const message = (
  seq: number,
  role: NormalizedMessage["role"],
  parts: NormalizedMessage["parts"],
  text = "",
): NormalizedMessage => ({
  messageKey: `m${seq}`,
  seq,
  role,
  createdAt: at(seq),
  parts,
  text,
});
const says = (seq: number, text: string) => message(seq, "user", [{ type: "text", text }], text);
const call = (toolKey: string, name: string, input: Schema.Json) =>
  ({ type: "tool_call", toolKey, name, input }) as const;
const under = (parentMessageKey: string, child: NormalizedMessage) => ({
  ...child,
  parentMessageKey,
});
const request = (requestKey: string, requestedAt: string, messageKey?: string) => ({
  requestKey,
  modelRaw: "claude-opus-5",
  requestedAt,
  usage: emptyUsage,
  usageBasis: "reported" as const,
  ...(messageKey === undefined ? {} : { messageKey }),
});

const conversation: NormalizedConversation = {
  conversationKey: "c",
  startedAt: at(0),
  endedAt: at(9),
  toolExecutions: [],
  messages: [
    says(0, "add a login page"),
    message(1, "assistant", [
      call("t1", "Edit", { file_path: "login.tsx" }),
      call("t2", "Bash", { command: "bun test && git status" }),
      call("t3", "mcp__linear__create_issue", {}),
    ]),
    message(2, "tool", [{ type: "tool_result", toolKey: "t1", output: "ok" }], "ok"),
    message(3, "user", [{ type: "tool_result", toolKey: "t2", output: "ok" }], "ok"),
    message(4, "assistant", [call("t4", "Skill", { skill: "review" })]),
    says(5, "why does the test fail?"),
    message(6, "assistant", [call("t5", "Read", { file_path: "login.tsx" })]),
  ],
  requests: [
    request("r1", at(1), "m1"),
    request("r2", at(4), "m4"),
    request("r3", at(7)),
    request("r4", at(6), "m6"),
  ],
};

test("turns start at user text, absorb tool results, and own their requests by message or by time", () => {
  const analysis = analyzeConversation(conversation);
  expect(analysis.turns.map((turn) => turn.category)).toEqual(["feature", "exploration"]);
  expect(analysis.turns[0]).toMatchObject({
    firstSeq: 0,
    userExcerpt: "add a login page",
    tools: ["Edit", "Bash", "mcp__linear__create_issue", "Skill"],
    skills: ["review"],
    skill: "review",
    mcpServers: ["linear"],
    commands: ["bun", "git"],
    edits: 1,
    requestKeys: ["r1", "r2"],
  });
  expect(analysis.turns[1]?.requestKeys).toEqual(["r4", "r3"]);
  expect([...analysis.turnOfRequest.entries()]).toEqual([
    ["r1", 0],
    ["r2", 0],
    ["r4", 1],
    ["r3", 1],
  ]);
  expect([...analysis.turnOfMessage.entries()]).toEqual([
    ["m0", 0],
    ["m1", 0],
    ["m2", 0],
    ["m3", 0],
    ["m4", 0],
    ["m5", 1],
    ["m6", 1],
  ]);
});

test("Codex command arrays retain argument boundaries between edits", () => {
  const edit = (toolKey: string) => call(toolKey, "edit", { path: "src/a.ts" });
  const shell = (toolKey: string, script: string) =>
    call(toolKey, "shell", { command: ["bash", "-lc", script] });
  const analysis = analyzeConversation({
    ...conversation,
    requests: [],
    messages: [
      says(0, "edit the file"),
      message(1, "assistant", [
        edit("edit1"),
        shell("read", "sed -n '1,2p' src/a.ts"),
        edit("edit2"),
        shell("check", "bun test && git status"),
        edit("edit3"),
      ]),
    ],
  });
  expect(analysis.turns[0]).toMatchObject({
    commands: ["sed", "bun", "git"],
    edits: 3,
    retries: 1,
  });
});

test("subagent threads fold into the spawning turn, repeated prompts merge, and patches name their file", () => {
  const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n*** End Patch";
  const spawned: NormalizedConversation = {
    ...conversation,
    messages: [
      says(0, "<command-name>/clear</command-name>"),
      says(1, "delegate the search"),
      under("m1", message(2, "assistant", [call("a1", "Agent", { prompt: "find it" })])),
      under(
        "m2",
        message(3, "user", [{ type: "tool_result", toolKey: "a1", output: "done" }], "done"),
      ),
      under("m2", says(4, "find it")),
      under("m4", message(5, "assistant", [call("p1", "apply_patch", patch)])),
      under("m5", message(6, "assistant", [call("s1", "shell", { command: ["bun", "test"] })])),
      under("m6", message(7, "assistant", [call("p2", "apply_patch", patch)])),
      under("m3", says(8, "now ship it")),
    ],
    requests: [request("r1", at(2), "m2"), request("r2", at(5), "m5"), request("r3", at(8), "m8")],
  };
  const analysis = analyzeConversation(spawned);
  expect(analysis.turns.map((turn) => [turn.userExcerpt, turn.category, turn.requestKeys])).toEqual(
    [
      ["delegate the search", "delegation", ["r1", "r2"]],
      ["now ship it", "conversation", ["r3"]],
    ],
  );
  expect(analysis.turns[0]).toMatchObject({
    firstSeq: 0,
    edits: 2,
    retries: 1,
    commands: ["bun"],
    tools: ["Agent", "apply_patch", "shell"],
  });
});

test("an image recorded after its prompt leaves the prompt's text", () => {
  const { turns } = analyzeConversation({
    ...conversation,
    requests: [],
    messages: [
      says(0, "match this design"),
      message(1, "user", [{ type: "image", mediaType: "image/png" }]),
    ],
  });
  expect(turns.map((turn) => turn.userExcerpt)).toEqual(["match this design"]);
});
