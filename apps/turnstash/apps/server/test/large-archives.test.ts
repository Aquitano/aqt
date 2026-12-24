import { expect } from "bun:test";

import { emptyUsage, type Normalizer } from "@aqt/turnstash-core";
import { pricingVersion } from "@aqt/turnstash-pricing";
import { eq, sql } from "drizzle-orm";
import { Effect, Option } from "effect";

import { Db } from "../src/db/client.ts";
import {
  conversations,
  conversationTurns,
  messages,
  modelRequests,
  pricingCatalogs,
  toolExecutions,
  valuations,
} from "../src/db/schema.ts";
import { normalizeConversation } from "../src/normalize.ts";
import { activeCatalog, upsertRule, valuePending } from "../src/valuation.ts";
import { dbTest, ingest, rowCount, wireRecord } from "./support.ts";

const archiveSize = 32_770;
const timestamp = "2026-10-01T00:00:00.000Z";

const valueAll = (version: string, active: boolean) =>
  Effect.flatMap(Db, (db) =>
    db.execute(sql`
      INSERT INTO ${valuations} (request_id, catalog_version, cost_usd, active, pricing_version)
      SELECT id, ${version}, 1, ${active}, ${pricingVersion} FROM ${modelRequests}
    `),
  );

const each = <T>(row: (index: number) => T) =>
  Array.from({ length: archiveSize }, (_, i) => row(i));
{
  let outputTokens = 1;
  const claude: Normalizer = {
    id: "claude",
    parserVersion: 1,
    conversationKeyOf: () => Option.some("large"),
    normalize: () => ({
      conversationKey: "large",
      startedAt: timestamp,
      endedAt: timestamp,
      messages: each((seq) => ({
        messageKey: `message-${seq}`,
        seq,
        role: seq === 0 ? "user" : "assistant",
        createdAt: timestamp,
        parts: [],
        text: "",
      })),
      toolExecutions: each((index) => ({
        toolKey: `tool-${index}`,
        messageKey: `message-${index}`,
        name: "Read",
        input: null,
        output: null,
        status: "ok",
      })),
      requests: each((index) => ({
        requestKey: `request-${index}`,
        messageKey: `message-${index}`,
        modelRaw: "gpt-5.5",
        requestedAt: timestamp,
        usage: { ...emptyUsage, outputTokens },
        usageBasis: "reported",
      })),
    }),
  };
  dbTest(
    "normalization retains large key sets and invalidates all changed valuations",
    function* () {
      yield* ingest([wireRecord("claude", "test/json/session.json", "0", "{}")]);
      expect(yield* normalizeConversation("claude", "large")).not.toBeNull();
      yield* valueAll((yield* activeCatalog()).version, true);
      outputTokens = 2;
      yield* normalizeConversation("claude", "large");
      for (const table of [messages, toolExecutions, modelRequests])
        expect(yield* rowCount(table)).toBe(archiveSize);
      expect(yield* rowCount(valuations)).toBe(0);
    },
    { overrides: { claude }, timeout: 120_000 },
  );
}

dbTest(
  "a catalog can activate and regroup more than 32767 conversations",
  function* () {
    const db = yield* Db;
    const live = yield* activeCatalog();
    yield* db.execute(sql`
      INSERT INTO ${conversations} (provider, conversation_key, started_at, ended_at, parser_version)
      SELECT 'claude', 'session-' || n, ${timestamp}::timestamptz, ${timestamp}::timestamptz, 1
      FROM generate_series(1, ${archiveSize}) AS n
    `);
    yield* db.execute(sql`
      INSERT INTO ${modelRequests} (conversation_id, provider, request_key, model_raw, model_id,
        requested_at, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cache_write_1h_tokens, reasoning_tokens, usage_basis, turn_index)
      SELECT id, 'claude', 'request', 'proxy-model', 'proxy-model', started_at, 1, 1, 0, 0, 0, 0, 'reported', 0
      FROM ${conversations}
    `);
    yield* db.execute(sql`
      INSERT INTO conversation_turns (conversation_id, turn_index, first_seq, started_at, user_excerpt,
        category, primary_model_id, tools, skills, mcp_servers, commands, edits, retries, analysis_version)
      SELECT id, 0, 0, started_at, '', 'other', 'proxy-model', '{}', '{}', '{}', '{}', 0, 0, 1 FROM ${conversations}
    `);
    yield* valueAll(live.version, true);
    yield* upsertRule("proxy-model", { kind: "alias", target: "gpt-5.5" });
    const [pending] = yield* db
      .select({ version: pricingCatalogs.version })
      .from(pricingCatalogs)
      .where(eq(pricingCatalogs.pending, true));
    if (pending === undefined) return yield* Effect.die("missing pending catalog");
    yield* valueAll(pending.version, false);
    // Bulk fixtures bypass the normal autovacuum interval. Refresh estimates before the worker's queries.
    for (const table of [conversations, modelRequests, conversationTurns, valuations])
      yield* db.execute(sql`ANALYZE ${table}`);
    yield* valuePending(1);
    expect((yield* activeCatalog()).version).toBe(pending.version);
    expect(
      yield* rowCount(conversationTurns, eq(conversationTurns.primaryModelId, "gpt-5.5")),
    ).toBe(archiveSize);
  },
  { timeout: 120_000 },
);
