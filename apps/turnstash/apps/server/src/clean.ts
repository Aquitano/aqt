import { isDeepStrictEqual } from "node:util";

import {
  isReadOnlyCommand,
  isReadTool,
  isShellTool,
  shellCommandOf,
} from "@aqt/turnstash-analysis";
import {
  isJsonArray,
  isJsonObject,
  jsonArrayAt,
  jsonObjectAt,
  jsonStringAt,
  mentionsFile,
  type MessagePart,
  type NormalizedConversation,
  type NormalizedToolExecution,
  parseJsonObject,
  type ProviderId,
} from "@aqt/turnstash-core";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Cause, Effect, Predicate, type Schema, Struct } from "effect";

import { lockConversations } from "./conversation-locks.ts";
import { Db, inTransaction } from "./db/client.ts";
import { failureSummary } from "./db/errors.ts";
import { conversations, dirtyConversations, sourceRecords } from "./db/schema.ts";
import { loadRecords, upsertConversation } from "./normalize.ts";
import { Normalizers } from "./registry.ts";
import { namesError } from "./searched-output.ts";

type Json = Schema.Json;
type JsonObject = Schema.JsonObject;

export const cleanedKinds = {
  reads: "Files and search results an agent read",
  output: "Long output of other commands, all but its start and end",
  internal: "Internal provider records that TurnStash never shows",
} as const;
type Kind = keyof typeof cleanedKinds;

const minRead = 512;
const minOutput = 4096;
const keptStart = 256;
const keptEnd = 2048;

const cutText = (text: string, kind: Kind, today: string): string => {
  if (text.length <= (kind === "output" ? minOutput : minRead)) return text;
  // An image that no record names any more is deleted from the server.
  if (mentionsFile(text)) return text;
  const kept = kind === "output" ? keptStart + keptEnd : 0;
  const note = `[TurnStash removed ${((text.length - kept) / 1000).toFixed(1)} KB here on ${today} to save space]`;
  return kind === "output"
    ? `${text.slice(0, keptStart)}\n${note}\n${text.slice(-keptEnd)}`.toWellFormed()
    : note;
};

// A Codex script can call any tool, and only what shell commands print is cut.
const callsOtherTools = (script: string) =>
  /\bALL_TOOLS\b|\btools\b(?!\.(?:exec_command|shell|shell_command|write_stdin)\b)/.test(script);

// Failed calls stay whole, and so does output that names an error, because search finds sessions by it.
const kindOf = ({ name, input, output, status }: NormalizedToolExecution): Kind | undefined => {
  if (status !== "ok" || output === null || namesError(output)) return undefined;
  if (isReadTool(name)) return "reads";
  if (!isShellTool(name) || (Predicate.isString(input) && callsOtherTools(input))) return undefined;
  const command = shellCommandOf(input);
  return command !== undefined && isReadOnlyCommand(command) ? "reads" : "output";
};

// No parser reads the text in these, and Codex repeats in them what other records hold.
const isInternal = (provider: ProviderId, record: JsonObject): boolean => {
  const type = jsonStringAt(record, "type") ?? "";
  if (provider === "claude") return type.startsWith("api-request");
  if (provider !== "codex") return false;
  const payload = jsonObjectAt(record, "payload");
  const kind = jsonStringAt(payload, "type") ?? "";
  const exitCode = jsonObjectAt(payload, "item")?.["exit_code"] ?? 0;
  return (
    /^(?:compacted|world_state)$/.test(type) ||
    (/^(?:compaction|additional_tools|item_completed)$/.test(kind) && exitCode === 0)
  );
};

const callIds = ["tool_use_id", "call_id", "callID", "callId", "toolCallId", "tool_call_id", "id"];
const isInput = (key: string) => /^(?:input|arguments|args|rawArgs|params|command|cmd)$/.test(key);

type Cut = (text: string, kind: Kind) => string;

const mapJson = (value: Json, map: (item: Json, key: string) => Json): Json => {
  if (isJsonArray(value)) return value.map((item) => map(item, ""));
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, map(item, key)]));
};

const cutStrings = (value: Json, kind: Kind, cut: Cut): Json =>
  Predicate.isString(value)
    ? cut(value, kind)
    : mapJson(value, (item, key) => (isInput(key) ? item : cutStrings(item, kind, cut)));

/** Cuts the strings in each object that names one of these calls, except for what the call was given. */
const cutCalls = (value: Json, calls: ReadonlyMap<string, Kind>, cut: Cut): Json => {
  const id = callIds.flatMap((key) => jsonStringAt(value, key) ?? []).find((key) => calls.has(key));
  const kind = calls.get(id ?? "");
  if (kind !== undefined) return cutStrings(value, kind, cut);
  return mapJson(value, (item, key) => {
    if (isInput(key)) return item;
    // Only the provider can check the signature under a thinking block.
    if (key === "signature" && Predicate.isString(item)) return cut(item, "internal");
    return cutCalls(item, calls, cut);
  });
};

const cutRecord = (
  provider: ProviderId,
  payload: string,
  calls: ReadonlyMap<string, Kind>,
  cut: Cut,
): string => {
  const record = parseJsonObject(payload);
  if (record === undefined) return payload;
  if (isInternal(provider, record)) return JSON.stringify(cutStrings(record, "internal", cut));
  // Claude Code repeats a result beside the message that holds it, without naming the call.
  const results = jsonArrayAt(jsonObjectAt(record, "message"), "content").flatMap(
    (block) => jsonStringAt(block, "tool_use_id") ?? [],
  );
  const copied = results.length > 0 && results.every((id) => calls.has(id));
  return JSON.stringify(
    mapJson(record, (item, key) =>
      key === "toolUseResult" && copied
        ? cutStrings(item, "reads", cut)
        : isInput(key)
          ? item
          : cutCalls(item, calls, cut),
    ),
  );
};

/** What the parser made of a session, apart from the output of these calls. */
const withoutOutput = (
  { messages, toolExecutions, ...rest }: NormalizedConversation,
  calls: ReadonlyMap<string, Kind>,
) => {
  const bare = <A extends MessagePart | NormalizedToolExecution>(item: A) =>
    "output" in item && calls.has(item.toolKey) ? { ...item, output: null } : item;
  return {
    ...rest,
    messages: messages.map(({ text: _text, parts, ...message }) => [message, parts.map(bare)]),
    toolExecutions: toolExecutions.map(bare),
  };
};

const noTally = () => ({
  reads: { items: 0, bytes: 0 },
  output: { items: 0, bytes: 0 },
  internal: { items: 0, bytes: 0 },
});

const idleSessions = (idleDays: number, id?: string) =>
  Effect.flatMap(Db, (db) =>
    db
      .select({
        id: conversations.id,
        provider: conversations.provider,
        conversationKey: conversations.conversationKey,
      })
      .from(conversations)
      .where(
        and(
          id === undefined ? undefined : eq(conversations.id, id),
          isNull(conversations.cleanedAt),
          sql`${conversations.endedAt} < now() - make_interval(days => ${idleDays})`,
          sql`NOT EXISTS (SELECT 1 FROM ${dirtyConversations}
            WHERE ${dirtyConversations.provider} = ${conversations.provider}
              AND ${dirtyConversations.conversationKey} = ${conversations.conversationKey})`,
          sql`NOT EXISTS (SELECT 1 FROM ${sourceRecords}
            WHERE ${sourceRecords.provider} = ${conversations.provider}
              AND ${sourceRecords.conversationKey} = ${conversations.conversationKey}
              AND ${sourceRecords.ingestedAt} > now() - make_interval(days => ${idleDays}))`,
        ),
      )
      .orderBy(asc(conversations.endedAt)),
  );

const cleanSession = Effect.fn("Clean.session")(function* (
  session: Effect.Success<ReturnType<typeof idleSessions>>[number],
  idleDays: number,
  preview: boolean,
) {
  const db = yield* Db;
  const { provider, conversationKey } = session;
  const normalizer = (yield* Normalizers)[provider];
  const tally = noTally();
  // Records may have arrived since the session was listed.
  yield* lockConversations([session]);
  if ((yield* idleSessions(idleDays, session.id)).length === 0) return tally;
  // The upload of an older session's images writes their names into its records without the lock above.
  yield* db.execute(sql`SELECT 1 FROM ${sourceRecords}
    WHERE provider = ${provider} AND conversation_key = ${conversationKey} FOR UPDATE`);
  const records = yield* loadRecords(provider, conversationKey);
  const before = normalizer.normalize(conversationKey, records);
  if (before === null) return tally;
  const calls = new Map(
    before.toolExecutions.flatMap((tool) => {
      const kind = kindOf(tool);
      return kind === undefined ? [] : [[tool.toolKey, kind] as const];
    }),
  );
  const today = new Date().toISOString().slice(0, 10);
  let cuts = 0;
  const cut: Cut = (text, kind) => {
    const next = cutText(text, kind, today);
    if (next === text) return text;
    cuts += 1;
    tally[kind].bytes += text.length - next.length;
    // The calls of the other kinds are counted below, because their output is stored several times.
    if (kind === "internal") tally[kind].items += 1;
    return next;
  };
  const changed = records.flatMap((record) => {
    const seen = cuts;
    const payload = cutRecord(provider, record.payload, calls, cut);
    return cuts > seen ? [{ ...record, payload }] : [];
  });
  const cleaned = new Map(changed.map((record) => [record.id, record]));
  const after = normalizer.normalize(
    conversationKey,
    records.map((record) => cleaned.get(record.id) ?? record),
  );
  // Whatever else the parser reads, such as usage, a prompt or an edit, has to come out as before.
  if (
    after === null ||
    !isDeepStrictEqual(withoutOutput(before, calls), withoutOutput(after, calls))
  )
    return yield* Effect.die("cleaning would change more than command output");
  const outputs = new Map(before.toolExecutions.map((tool) => [tool.toolKey, tool.output ?? ""]));
  for (const { toolKey, output } of after.toolExecutions) {
    const kind = calls.get(toolKey);
    const saved = (outputs.get(toolKey)?.length ?? 0) - (output?.length ?? 0);
    if (kind === undefined || saved === 0) continue;
    tally[kind].items += 1;
    tally[kind].bytes += saved;
  }
  if (preview) return tally;
  if (changed.length > 0) {
    yield* db.execute(sql`UPDATE ${sourceRecords} AS record SET payload = cleaned.payload
      FROM unnest(${sql.param(changed.map(({ id }) => id))}::bigint[],
        ${sql.param(changed.map(({ payload }) => payload))}::text[]) AS cleaned(id, payload)
      WHERE record.id = cleaned.id`);
    const machineIds = [...new Set(records.map((record) => record.machineId))];
    yield* upsertConversation(provider, after, normalizer.parserVersion, machineIds);
  }
  yield* db
    .update(conversations)
    .set({ cleanedAt: sql`now()` })
    .where(eq(conversations.id, session.id));
  return tally;
}, inTransaction);

/**
 * Goes over the sessions that ended and last received records this many days ago, each in its own transaction.
 * A preview adds up what would go and changes nothing.
 */
export const cleanIdle = Effect.fn("Clean.idle")(function* (
  idleDays: number,
  { preview = false } = {},
) {
  const total = { sessions: 0, failed: 0, ...noTally() };
  for (const session of yield* idleSessions(idleDays)) {
    const tally = yield* cleanSession(session, idleDays, preview).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) =>
          Effect.logWarning("a session could not be cleaned and stays as it is", {
            provider: session.provider,
            conversationKey: session.conversationKey,
            ...failureSummary(cause),
          }).pipe(Effect.as(null)),
      ),
    );
    if (tally === null) total.failed += 1;
    else if (Object.values(tally).some(({ bytes }) => bytes > 0)) total.sessions += 1;
    for (const kind of Struct.keys(cleanedKinds)) {
      total[kind].items += tally?.[kind].items ?? 0;
      total[kind].bytes += tally?.[kind].bytes ?? 0;
    }
  }
  return total;
});
