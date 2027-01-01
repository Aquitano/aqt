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
import { conversations, dirtyConversations, recordSegments, sourceRecords } from "./db/schema.ts";
import { loadRecords, replaceTranscript } from "./normalize.ts";
import { Normalizers } from "./registry.ts";
import { namesError } from "./searched-output.ts";
import { packSegment } from "./segments.ts";

type Json = Schema.Json;
type JsonObject = Schema.JsonObject;

export const cleanedKinds = {
  reads: "Files and search results an agent read",
  output: "Long output of other calls, all but its start and end",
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

// Codex returns what a command printed so far, and only a later call says whether it worked.
const stillRuns = (output: string) =>
  /\brunning with (?:session|cell) ID \S/.test(output.slice(0, 300)) ||
  /"session_id\\*":\s*\d/.test(output);

// Failed calls stay whole, and so does output that names an error, because search finds sessions by it.
const kindOf = ({ name, input, output, status }: NormalizedToolExecution): Kind | undefined => {
  if (status !== "ok" || output === null || namesError(output) || stillRuns(output))
    return undefined;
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
  const kind = jsonStringAt(jsonObjectAt(record, "payload"), "type") ?? "";
  return /^(?:compacted|world_state)$/.test(type) || /^(?:compaction|additional_tools)$/.test(kind);
};

// Codex writes what a script's calls returned only in its events, so a successful one keeps its start and end.
const isFinishedCall = (event: JsonObject): boolean => {
  const payload = jsonObjectAt(event, "payload");
  const kind = jsonStringAt(payload, "type");
  if (kind === "exec_command_end") return payload?.["exit_code"] === 0;
  if (kind !== "item_completed") return false;
  const item = jsonObjectAt(payload, "item");
  const type = jsonStringAt(item, "type");
  if (type === "CommandExecution") return item?.["exit_code"] === 0;
  return (
    type === "McpToolCall" &&
    jsonStringAt(item, "status") === "completed" &&
    (item?.["error"] ?? null) === null &&
    jsonObjectAt(item, "result")?.["isError"] !== true
  );
};

const callIds = ["tool_use_id", "call_id", "callID", "callId", "toolCallId", "tool_call_id", "id"];
const isInput = (key: string) =>
  /^(?:input|arguments|args|argv|rawArgs|params|command|cmd|parsed_cmd)$/.test(key);

// The id in the records: the parser marks Copilot's ids, and the ids that OpenCode's models use again.
const recordId = (toolKey: string) => toolKey.replace(/^tool:/, "").replace(/@.*$/s, "");

/** The calls whose output can be cut. An id that also names a different or a failed call is left out. */
const callsToCut = ({ messages, toolExecutions }: NormalizedConversation) => {
  const kept = new Set<string>();
  const first = new Map<string, readonly [string, unknown]>();
  const compare = (toolKey: string, call: readonly [string, unknown]) => {
    const id = recordId(toolKey);
    if (!isDeepStrictEqual(first.get(id) ?? call, call)) kept.add(id);
    first.set(id, call);
  };
  for (const part of messages.flatMap(({ parts }) => parts)) {
    if (part.type === "tool_result" && part.isError === true) kept.add(recordId(part.toolKey));
    if (part.type === "tool_call") compare(part.toolKey, [part.name, part.input]);
  }
  // Some parsers keep only the last call of an id here, and no message part for it.
  for (const { toolKey, name, input } of toolExecutions) compare(toolKey, [name, input]);
  const kinds = toolExecutions.map((tool) => [tool.toolKey, kindOf(tool)] as const);
  for (const [toolKey, kind] of kinds) if (kind === undefined) kept.add(recordId(toolKey));
  return new Map(
    kinds.flatMap(([toolKey, kind]) =>
      kind === undefined || kept.has(recordId(toolKey)) ? [] : [[toolKey, kind] as const],
    ),
  );
};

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

// One part of a result can name the error that the log beside it explains, and a provider's own copy can show an
// error that the output the parser read was too short for. The text beside an image says what it shows.
const cutResult = (value: Json, kind: Kind, cut: Cut): Json => {
  const whole = JSON.stringify(value);
  return namesError(whole) || mentionsFile(whole) ? value : cutStrings(value, kind, cut);
};

/** Cuts the strings in each object that names one of these calls, except for what the call was given. */
const cutCalls = (value: Json, calls: ReadonlyMap<string, Kind>, cut: Cut): Json => {
  const id = callIds.flatMap((key) => jsonStringAt(value, key) ?? []).find((key) => calls.has(key));
  const kind = calls.get(id ?? "");
  // A later call with the same id can have worked.
  if (isJsonObject(value) && (value["isError"] === true || value["is_error"] === true))
    return value;
  if (kind !== undefined) return cutResult(value, kind, cut);
  return mapJson(value, (item, key) => {
    if (isInput(key)) return item;
    // Only the provider can check the signature under a thinking block.
    if (key === "signature" && Predicate.isString(item)) return cut(item, "internal");
    return cutCalls(item, calls, cut);
  });
};

const cutRecord = (
  provider: ProviderId,
  record: JsonObject,
  calls: ReadonlyMap<string, Kind>,
  cut: Cut,
): Json => {
  if (isInternal(provider, record)) return cutStrings(record, "internal", cut);
  // Failed calls, edits and plans stay whole, even when they carry the id of a command that worked.
  if (provider === "codex" && jsonStringAt(record, "type") === "event_msg")
    return isFinishedCall(record) ? cutResult(record, "output", cut) : record;
  // Claude Code repeats a result beside the message that holds it, without naming the call.
  const results = jsonArrayAt(jsonObjectAt(record, "message"), "content").flatMap(
    (block) => jsonStringAt(block, "tool_use_id") ?? [],
  );
  const kinds = results.map((id) => calls.get(id));
  const copied = kinds.length > 0 && !kinds.includes(undefined);
  return mapJson(record, (item, key) =>
    key === "toolUseResult" && copied
      ? cutResult(item, kinds.includes("output") ? "output" : "reads", cut)
      : isInput(key)
        ? item
        : cutCalls(item, calls, cut),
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
  // What goes from packed segments as they are on the disk, and from columns that Postgres compresses by itself.
  packedBytes: 0,
  columnBytes: 0,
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
  if (!preview)
    yield* db.execute(sql`SELECT 1 FROM ${sourceRecords}
      WHERE provider = ${provider} AND conversation_key = ${conversationKey} ORDER BY id FOR UPDATE`);
  const records = yield* loadRecords(provider, conversationKey);
  const before = normalizer.normalize(conversationKey, records);
  if (before === null) return tally;
  // Lets requests through between the steps that hold the thread.
  yield* Effect.yieldNow;
  const calls = callsToCut(before);
  const ids = new Map([...calls].map(([toolKey, kind]) => [recordId(toolKey), kind]));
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
  const changed: Array<(typeof records)[number]> = [];
  const cleaned: Array<(typeof records)[number]> = [];
  for (const record of records) {
    // Nothing in a record this short is long enough to cut.
    const parsed = record.payload.length > minRead ? parseJsonObject(record.payload) : undefined;
    const seen = cuts;
    const next = parsed === undefined ? null : cutRecord(provider, parsed, ids, cut);
    if (cuts === seen) {
      cleaned.push(record);
      continue;
    }
    const shorter = { ...record, payload: JSON.stringify(next) };
    if (record.segmentRef === null)
      tally.columnBytes += record.payload.length - shorter.payload.length;
    changed.push(shorter);
    cleaned.push(shorter);
  }
  const done = db
    .update(conversations)
    .set({ cleanedAt: sql`now()` })
    .where(eq(conversations.id, session.id));
  if (cuts === 0) {
    if (!preview) yield* done;
    return tally;
  }
  yield* Effect.yieldNow;
  const after = normalizer.normalize(conversationKey, cleaned);
  yield* Effect.yieldNow;
  // Whatever else the parser reads, such as usage, a prompt or an edit, has to come out as before.
  if (
    after === null ||
    !isDeepStrictEqual(withoutOutput(before, calls), withoutOutput(after, calls))
  ) {
    yield* Effect.logWarning("a session stays whole, because more than output would change", {
      provider,
      conversationKey,
    });
    if (!preview) yield* done;
    return null;
  }
  const outputs = new Map(before.toolExecutions.map((tool) => [tool.toolKey, tool.output ?? ""]));
  for (const { toolKey, output } of after.toolExecutions) {
    const kind = calls.get(toolKey);
    const saved = (outputs.get(toolKey)?.length ?? 0) - (output?.length ?? 0);
    if (kind === undefined || saved === 0) continue;
    tally[kind].items += 1;
    tally[kind].bytes += saved;
    tally.columnBytes += saved;
  }
  // The records keep pointing at their segment, which is packed again with all that it still holds for them.
  for (const segmentRef of new Set(changed.map((record) => record.segmentRef))) {
    if (segmentRef === null) continue;
    const entries = cleaned
      .filter((record) => record.segmentRef === segmentRef)
      .toSorted((a, b) => a.id - b.id)
      .map(({ id, payload }) => [id, payload] as const);
    const data = yield* packSegment(entries);
    const [old] = yield* db
      .select({ bytes: sql<number>`octet_length(${recordSegments.data})` })
      .from(recordSegments)
      .where(eq(recordSegments.id, segmentRef));
    tally.packedBytes += (old?.bytes ?? 0) - data.length;
    if (!preview)
      yield* db
        .update(recordSegments)
        .set({ data, records: entries.length })
        .where(eq(recordSegments.id, segmentRef));
  }
  if (preview) return tally;
  const plain = changed.filter(({ segmentRef }) => segmentRef === null);
  if (plain.length > 0)
    yield* db.execute(sql`UPDATE ${sourceRecords} AS record SET payload = cleaned.payload
      FROM unnest(${sql.param(plain.map(({ id }) => id))}::bigint[],
        ${sql.param(plain.map(({ payload }) => payload))}::text[]) AS cleaned(id, payload)
      WHERE record.id = cleaned.id`);
  yield* replaceTranscript(session.id, after);
  yield* done;
  return tally;
}, inTransaction);

/**
 * Goes over the sessions that ended and last received records this many days ago, each in its own transaction.
 * A preview adds up what would go and changes nothing.
 */
export const cleanIdle = Effect.fn("Clean.idle")(function* (
  idleDays: number,
  { preview = false }: { readonly preview?: boolean } = {},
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
    if (tally === null) {
      total.failed += 1;
      continue;
    }
    const kinds = Struct.keys(cleanedKinds);
    if (kinds.some((kind) => tally[kind].bytes > 0)) total.sessions += 1;
    for (const kind of kinds) {
      total[kind].items += tally[kind].items;
      total[kind].bytes += tally[kind].bytes;
    }
    total.packedBytes += tally.packedBytes;
    total.columnBytes += tally.columnBytes;
  }
  return total;
});
