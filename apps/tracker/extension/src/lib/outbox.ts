import { type } from "arktype";
import { type DBSchema, type IDBPDatabase, openDB } from "idb";
import { v7 as uuidv7 } from "uuid";

import { backoffMs } from "./backoff.ts";
import { CapturePayload, TrackerEvent } from "./events.ts";

const DB_NAME = "tracker-outbox";
const DB_VERSION = 1;

const RowBase = type({
  id: "string",
  created_at: "string",
  attempt_count: "number",
  next_attempt_at: "string",
});
export const EventRow = RowBase.and({ payload: TrackerEvent });
export type EventRow = typeof EventRow.infer;
export const CaptureRow = RowBase.and({ payload: CapturePayload });
export type CaptureRow = typeof CaptureRow.infer;

export type StoreName = "events" | "captures";

// A signed-out extension keeps enqueueing: 401 is retryable, so nothing evicts
// on failure, and the article fallback means every page is a capture. Captures
// carry whole documents, which is why they are bounded far lower than events.
const CAPACITY = { events: 10_000, captures: 200 } satisfies Record<StoreName, number>;

interface Outbox extends DBSchema {
  events: { key: string; value: unknown };
  captures: { key: string; value: unknown };
}

let connection: Promise<IDBPDatabase<Outbox>> | undefined;

function database(): Promise<IDBPDatabase<Outbox>> {
  connection ??= openDB<Outbox>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      db.createObjectStore("events", { keyPath: "id" });
      db.createObjectStore("captures", { keyPath: "id" });
    },
  });
  return connection;
}

/// Returns how many rows the insert evicted, so the caller can report them
/// the same way it reports rows the server rejected.
export function enqueueEvent(event: TrackerEvent): Promise<number> {
  return enqueue("events", event);
}

export function enqueueCapture(payload: CapturePayload): Promise<number> {
  return enqueue("captures", payload);
}

async function enqueue(name: StoreName, payload: TrackerEvent | CapturePayload): Promise<number> {
  const db = await database();
  const now = new Date().toISOString();
  await db.put(name, {
    id: uuidv7(),
    created_at: now,
    attempt_count: 0,
    next_attempt_at: now,
    payload,
  });
  const overflow = (await db.count(name)) - CAPACITY[name];
  if (overflow <= 0) return 0;
  // Row ids are UUIDv7, so ascending key order is insertion order and the
  // first keys are the oldest.
  const oldest = await db.getAllKeys(name, null, overflow);
  await removeRows(name, oldest);
  return oldest.length;
}

async function eventRows(): Promise<EventRow[]> {
  return (await (await database()).getAll("events")).flatMap((item) => {
    const decoded = EventRow(item);
    return decoded instanceof type.errors ? [] : [decoded];
  });
}

export async function dueEvents(limit: number): Promise<EventRow[]> {
  const now = new Date().toISOString();
  const ordered = await eventRows();
  const blocked = ordered.findIndex((row) => row.next_attempt_at > now);
  return ordered.slice(0, blocked < 0 ? limit : Math.min(blocked, limit));
}

/// A cursor rather than `getAll`, because the caller only ever uploads the head
/// and a capture carries a whole document: reading every queued one would pull
/// hundreds of megabytes into the service worker on each pass.
export async function nextDueCapture(): Promise<CaptureRow | undefined> {
  const now = new Date().toISOString();
  // Row ids are UUIDv7, so the cursor walks oldest first.
  let cursor = await (await database()).transaction("captures").store.openCursor();
  while (cursor) {
    const row = CaptureRow(cursor.value);
    if (!(row instanceof type.errors) && row.next_attempt_at <= now) return row;
    cursor = await cursor.continue();
  }
  return undefined;
}

/// Drops everything queued about forgotten pages, so none of it reaches the
/// server again: page views whose URL `forgotten` accepts or whose id is in
/// `ids`, their spans and any other span in `ids`, and the captures of those
/// page views or of a forgotten URL. A page view that stays loses a forgotten
/// referrer.
export async function purge(
  forgotten: (url: string) => boolean,
  ids: ReadonlySet<string>,
): Promise<{ events: number; captures: number }> {
  const events = await eventRows();
  const dropped = new Set(ids);
  for (const { payload } of events) {
    if (payload.type === "page_view" && forgotten(payload.url)) dropped.add(payload.id);
  }
  for (const { payload } of events) {
    if (payload.type === "span_start" && dropped.has(payload.page_view_id)) dropped.add(payload.id);
  }
  const doomed = events.filter((row) => dropped.has(row.payload.id));
  const unreferred = events.flatMap((row) => {
    if (row.payload.type !== "page_view" || dropped.has(row.payload.id)) return [];
    const { referrer, ...payload } = row.payload;
    return referrer !== undefined && forgotten(referrer) ? [{ ...row, payload }] : [];
  });
  const { store } = (await database()).transaction("events", "readwrite");
  await Promise.all([
    ...doomed.map((row) => store.delete(row.id)),
    ...unreferred.map((row) => store.put(row)),
  ]);
  const captures = await purgeCaptures(
    ({ meta }) => dropped.has(meta.page_view_id) || forgotten(meta.url),
  );
  return { events: doomed.length, captures };
}

async function purgeCaptures(doomed: (capture: CapturePayload) => boolean): Promise<number> {
  let cursor = await (await database()).transaction("captures", "readwrite").store.openCursor();
  let removed = 0;
  while (cursor) {
    const row = CaptureRow(cursor.value);
    if (!(row instanceof type.errors) && doomed(row.payload)) {
      await cursor.delete();
      removed += 1;
    }
    cursor = await cursor.continue();
  }
  return removed;
}

export async function removeRows(name: StoreName, ids: readonly string[]): Promise<void> {
  const { store } = (await database()).transaction(name, "readwrite");
  await Promise.all(ids.map((id) => store.delete(id)));
}

export async function markFailed(
  name: StoreName,
  failed: readonly (EventRow | CaptureRow)[],
): Promise<void> {
  const { store } = (await database()).transaction(name, "readwrite");
  await Promise.all(
    failed.map(async (row) => {
      // A full outbox may have evicted the row while its upload was in flight.
      if ((await store.count(row.id)) === 0) return;
      const attempt_count = row.attempt_count + 1;
      const next_attempt_at = new Date(Date.now() + backoffMs(attempt_count)).toISOString();
      await store.put({ ...row, attempt_count, next_attempt_at });
    }),
  );
}

export async function pendingCounts(): Promise<{ events: number; captures: number }> {
  const db = await database();
  const [events, captures] = await Promise.all([db.count("events"), db.count("captures")]);
  return { events, captures };
}
