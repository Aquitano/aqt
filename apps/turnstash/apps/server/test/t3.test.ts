import { expect } from "bun:test";

import type { T3Run, T3Thread } from "@aqt/turnstash-core";
import { Effect } from "effect";

import { listConversations } from "../src/conversations.ts";
import { ensureReaderRole, runQuery } from "../src/query.ts";
import { applyT3Batch } from "../src/t3.ts";
import { dbTest, insertConversation, insertMachines, machineA } from "./support.ts";

const sessionKey = "6F1C2A4E-0000-4000-8000-000000000001";
const sync = (run: Partial<T3Run>, ...threads: ReadonlyArray<T3Thread>) =>
  applyT3Batch(machineA, {
    machineId: machineA,
    threads,
    runs: [
      {
        id: "run:thread:t1:ordinal:1",
        threadId: "t1",
        ordinal: 1,
        provider: "claudeAgent",
        status: "running",
        model: "claude-opus-5-5",
        effort: "high",
        fast: false,
        requestedAt: "2026-11-01T10:00:00.000Z",
        startedAt: "2026-11-01T10:00:02.000Z",
        completedAt: null,
        attempts: 1,
        nativeSessionId: sessionKey,
        ...run,
      },
    ],
  });
const thread: T3Thread = {
  id: "t1",
  title: "Improve the invoice search",
  project: null,
  projectRoot: null,
  provider: "claudeAgent",
  createdBy: null,
  creationSource: null,
  parentThreadId: null,
  relationship: null,
  model: null,
  effort: null,
  fast: null,
  branch: "feat/billing",
  worktreePath: null,
  pullRequests: [],
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:05:02.000Z",
  archivedAt: "2026-11-01T11:00:00.000Z",
  deletedAt: null,
};

dbTest(
  "a newer copy of a run replaces the stored one, an older one does not, and a retry drops the old session",
  function* () {
    yield* ensureReaderRole();
    yield* insertMachines;
    const session = yield* insertConversation({ conversationKey: sessionKey });
    const found = (q: string) =>
      Effect.map(listConversations({ q }), ({ items }) => items.map(({ id }) => id));

    yield* sync({});
    yield* sync({ status: "completed", completedAt: "2026-11-01T10:05:02.000Z" }, thread);
    yield* sync({});
    for (const q of ["invoice", "feat/billing", "t1", "6f1c2a4e"])
      expect(yield* found(q)).toEqual([session]);
    const result = yield* runQuery({
      sql: "select machine, status, queued_seconds, duration_seconds, session_id from t3_runs",
    });
    expect(result.rows).toEqual([["a", "completed", 2, 300, session]]);

    yield* sync({ attempts: 2, nativeSessionId: null });
    expect(yield* found("invoice")).toEqual([]);
    const retried = yield* runQuery({
      sql: "select attempts, status, completed_at, native_session_id from t3_runs",
    });
    expect(retried.rows).toEqual([[2, "running", null, null]]);
  },
);
