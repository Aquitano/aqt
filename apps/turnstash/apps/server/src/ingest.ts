import { BadRequest } from "@aqt/turnstash-api";
import type {
  ImageBatch,
  IngestBatch,
  IngestResult,
  MachineId,
  ProviderId,
  Tombstone,
} from "@aqt/turnstash-core";
import { ConversationKey, nameReferences, RecordKey, StreamId } from "@aqt/turnstash-core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect, Metric, Option } from "effect";

import { opensAttachment, skippedImages } from "./agent-images.ts";
import { heldFiles, lackingFiles, linkFiles, setRecordBlobs } from "./blobs.ts";
import { ServerConfig } from "./config.ts";
import { lockConversations } from "./conversation-locks.ts";
import { Db, inTransaction } from "./db/client.ts";
import {
  dirtyConversations,
  ingestBatches,
  machines,
  recordBlobs,
  sourceRecords,
  sourceStreams,
  tombstones,
} from "./db/schema.ts";
import { excluded } from "./db/sql.ts";
import { Normalizers, storedRecordOf } from "./registry.ts";
import { scrubText } from "./scrub.ts";
import { payloadsOf } from "./segments.ts";
import { batchesIngested, recordsIngested } from "./telemetry.ts";

type RecordOutcome = "accepted" | "replaced" | "duplicate";

const streamKey = (provider: string, streamId: string) => `${provider}\u0000${streamId}`;
const recordRef = (streamRef: number | string, recordKey: string) =>
  `${streamRef}\u0000${recordKey}`;

// New records may be exactly what a failing conversation was missing, so a fresh mark also clears its backoff.
// The mark comes due once the conversation stops receiving batches. Otherwise a first sync rebuilds a long
// session from all its records after every batch.
export const markDirty = Effect.fn("Ingest.markDirty")(function* (
  keys: ReadonlyArray<{ readonly provider: ProviderId; readonly conversationKey: string }>,
) {
  if (keys.length === 0) return;
  const db = yield* Db;
  const { normalizeSettleMillis } = yield* ServerConfig;
  const due = sql`statement_timestamp() + make_interval(secs => ${normalizeSettleMillis / 1000})`;
  yield* db
    .insert(dirtyConversations)
    .values(
      keys.map((key) => ({
        provider: key.provider,
        conversationKey: key.conversationKey,
        markedAt: due,
      })),
    )
    .onConflictDoUpdate({
      target: [dirtyConversations.provider, dirtyConversations.conversationKey],
      set: { markedAt: due, attempts: 0 },
    });
});

export const applyBatch = Effect.fn("Ingest.applyBatch")(function* (
  machineId: MachineId,
  batch: IngestBatch,
) {
  const normalizers = yield* Normalizers;

  const streams = new Map(
    batch.records.map(({ provider, streamId }) => [
      streamKey(provider, streamId),
      { provider, streamId },
    ]),
  );

  const records = batch.records.map((record) => ({
    record,
    conversationKey: Option.getOrNull(
      normalizers[record.provider].conversationKeyOf(record.streamId, record.payload),
    ),
  }));
  const providers = [...new Set(batch.records.map((record) => record.provider))];
  const conversationKeys = records.flatMap(({ record: { provider }, conversationKey }) =>
    conversationKey === null ? [] : [{ provider, conversationKey }],
  );

  const outcome = yield* inTransaction(
    Effect.gen(function* () {
      const tx = yield* Db;
      const claimed = yield* tx
        .insert(ingestBatches)
        .values({ id: batch.batchId, machineId, accepted: 0, duplicates: 0, replaced: 0 })
        .onConflictDoNothing({ target: ingestBatches.id })
        .returning({ id: ingestBatches.id });
      if (claimed.length === 0) {
        const [previous] = yield* tx
          .select()
          .from(ingestBatches)
          .where(eq(ingestBatches.id, batch.batchId));
        if (previous === undefined) return yield* Effect.die("batch acknowledgement disappeared");
        if (previous.machineId !== machineId)
          return yield* new BadRequest({ message: "batchId belongs to another machine" });
        return {
          result: {
            batchId: batch.batchId,
            accepted: previous.accepted,
            duplicates: previous.duplicates,
            replaced: previous.replaced,
          } satisfies IngestResult,
          tally: null,
        };
      }
      yield* lockConversations(conversationKeys);
      const deleted =
        providers.length === 0
          ? []
          : yield* tx
              .select({
                provider: tombstones.provider,
                conversationKey: tombstones.conversationKey,
              })
              .from(tombstones)
              .where(inArray(tombstones.provider, providers));
      const isTombstoned = (provider: ProviderId, conversationKey: string | null) =>
        conversationKey !== null &&
        deleted.some((row) => row.provider === provider && row.conversationKey === conversationKey);
      const counts = { accepted: 0, duplicate: 0, replaced: 0 };
      const tally = new Map<
        string,
        { provider: ProviderId; outcome: RecordOutcome; count: number }
      >();
      const note = (provider: ProviderId, outcome: RecordOutcome) => {
        counts[outcome] += 1;
        const key = `${provider}\u0000${outcome}`;
        const entry = tally.get(key) ?? { provider, outcome, count: 0 };
        tally.set(key, { ...entry, count: entry.count + 1 });
      };
      const dirty = new Map<string, { provider: ProviderId; conversationKey: string }>();
      const touch = (provider: ProviderId, conversationKey: string | null) => {
        if (conversationKey !== null)
          dirty.set(`${provider}\u0000${conversationKey}`, { provider, conversationKey });
      };

      // One statement per step for the whole batch: most streams carry a single record, so per-stream round trips
      // dominated ingest while the conversation locks were held.
      const streamRows =
        streams.size === 0
          ? []
          : yield* tx
              .insert(sourceStreams)
              .values([...streams.values()].map((stream) => ({ machineId, ...stream })))
              .onConflictDoUpdate({
                target: [sourceStreams.machineId, sourceStreams.provider, sourceStreams.streamId],
                set: { lastSeenAt: sql`now()` },
              })
              .returning({
                id: sourceStreams.id,
                provider: sourceStreams.provider,
                streamId: sourceStreams.streamId,
              });
      const streamRefs = new Map(
        streamRows.map((row) => [streamKey(row.provider, row.streamId), row.id]),
      );
      // Rows matching a stream and a key from two different records are fetched too and never looked up.
      const existing =
        streamRows.length === 0
          ? []
          : yield* tx
              .select({
                streamRef: sourceRecords.streamRef,
                recordKey: sourceRecords.recordKey,
                contentHash: sourceRecords.contentHash,
                conversationKey: sourceRecords.conversationKey,
                observedAt: sourceRecords.observedAt,
              })
              .from(sourceRecords)
              .where(
                and(
                  inArray(sourceRecords.streamRef, [...streamRefs.values()]),
                  inArray(sourceRecords.recordKey, [
                    ...new Set(batch.records.map((record) => record.recordKey)),
                  ]),
                ),
              );
      const known = new Map(existing.map((row) => [recordRef(row.streamRef, row.recordKey), row]));

      const pending = new Map<
        string,
        {
          readonly row: typeof sourceRecords.$inferInsert;
          readonly stored: ReturnType<typeof storedRecordOf>;
          readonly skipped: ReadonlySet<string>;
        }
      >();
      for (const { record, conversationKey } of records) {
        const streamRef = streamRefs.get(streamKey(record.provider, record.streamId));
        if (streamRef === undefined) continue;
        const ref = recordRef(streamRef, record.recordKey);
        const previousRow = known.get(ref);
        const observedAt = new Date(record.observedAt);
        // Agents push batches concurrently, so an older version of a record can arrive after a newer one.
        if (
          previousRow?.contentHash === record.contentHash ||
          (previousRow !== undefined && previousRow.observedAt > observedAt) ||
          isTombstoned(record.provider, conversationKey)
        ) {
          note(record.provider, "duplicate");
          continue;
        }
        const stored = storedRecordOf(
          normalizers[record.provider],
          record.streamId,
          record.payload,
        );
        const row = {
          streamRef,
          provider: record.provider,
          recordKey: record.recordKey,
          // The agent's hash stays, so a resent record is still recognised as a duplicate.
          contentHash: record.contentHash,
          payload: scrubText(stored.payload),
          observedAt,
          redactions: record.redactions,
          conversationKey,
        };
        note(record.provider, previousRow === undefined ? "accepted" : "replaced");
        touch(record.provider, previousRow?.conversationKey ?? null);
        touch(record.provider, conversationKey);
        known.set(ref, row);
        pending.set(ref, {
          row,
          stored,
          skipped: yield* skippedImages(normalizers[record.provider], conversationKey, {
            ...record,
            payload: stored.payload,
          }),
        });
      }
      if (pending.size > 0) {
        const written = yield* tx
          .insert(sourceRecords)
          .values(Array.from(pending.values(), ({ row }) => row))
          .onConflictDoUpdate({
            target: [sourceRecords.streamRef, sourceRecords.recordKey],
            set: {
              ...excluded(sourceRecords, [
                "contentHash",
                "payload",
                "observedAt",
                "redactions",
                "conversationKey",
              ]),
              // A replaced record is stored inline again; its sealed copy is no longer read.
              segmentRef: sql`NULL`,
              ingestedAt: sql`now()`,
            },
            setWhere: sql`${sourceRecords.observedAt} <= excluded.observed_at`,
          })
          .returning({
            id: sourceRecords.id,
            streamRef: sourceRecords.streamRef,
            recordKey: sourceRecords.recordKey,
          });
        yield* setRecordBlobs(
          written.flatMap(({ id, streamRef, recordKey }) => {
            const entry = pending.get(recordRef(streamRef, recordKey));
            return entry === undefined ? [] : [{ id, ...entry.stored, skipped: entry.skipped }];
          }),
        );
      }

      yield* markDirty([...dirty.values()]);
      const { accepted, duplicate: duplicates, replaced } = counts;
      yield* tx
        .update(ingestBatches)
        .set({ accepted, duplicates, replaced })
        .where(eq(ingestBatches.id, batch.batchId));
      const [machine] = yield* tx
        .update(machines)
        .set({ lastSeenAt: sql`now()`, agentVersion: batch.agentVersion })
        .where(eq(machines.id, machineId))
        .returning({ name: machines.name });
      return {
        result: { batchId: batch.batchId, accepted, duplicates, replaced } satisfies IngestResult,
        tally: { machine: machine?.name ?? machineId, entries: [...tally.values()] },
      };
    }),
  );
  // Counted after the commit, so a rolled-back batch or a replayed acknowledgement is never counted.
  if (outcome.tally !== null) {
    const { machine, entries } = outcome.tally;
    yield* Metric.update(Metric.withAttributes(batchesIngested, { machine }), 1);
    for (const entry of entries)
      yield* Metric.update(
        Metric.withAttributes(recordsIngested, {
          machine,
          provider: entry.provider,
          outcome: entry.outcome,
        }),
        entry.count,
      );
  }
  return outcome.result;
});

/**
 * Takes the images of records that are already stored, and answers which files have yet to arrive. Records that
 * came before the server kept images do not name them. Those get the digests added, and their conversations are
 * built again.
 */
export const linkImages = Effect.fn("Ingest.linkImages")(function* (
  machineId: MachineId,
  records: ImageBatch["records"],
) {
  const db = yield* Db;
  const refOf = (row: { provider: string; streamId: string; recordKey: string }) =>
    recordRef(streamKey(row.provider, row.streamId), row.recordKey);
  const sent = new Map(records.map((record) => [refOf(record), record]));
  const rows = yield* db
    .select({
      id: sourceRecords.id,
      provider: sourceRecords.provider,
      conversationKey: sourceRecords.conversationKey,
      streamId: sourceStreams.streamId,
      recordKey: sourceRecords.recordKey,
      observedAt: sourceRecords.observedAt,
      contentHash: sourceRecords.contentHash,
      payload: sourceRecords.payload,
      segmentRef: sourceRecords.segmentRef,
    })
    .from(sourceRecords)
    .innerJoin(sourceStreams, eq(sourceStreams.id, sourceRecords.streamRef))
    .where(
      and(
        eq(sourceStreams.machineId, machineId),
        inArray(sourceStreams.streamId, [...new Set(records.map((record) => record.streamId))]),
        inArray(sourceRecords.recordKey, [...new Set(records.map((record) => record.recordKey))]),
      ),
    )
    .orderBy(asc(sourceRecords.id))
    .for("update", { of: sourceRecords });
  // Rows matching a stream and a key from two different records are fetched too.
  const found = rows.flatMap((row) => {
    const record = sent.get(refOf(row));
    return record?.contentHash === row.contentHash
      ? [
          {
            ...row,
            images: record.images,
            sha256s: new Set(record.images.map((image) => image.sha256)),
          },
        ]
      : [];
  });
  const links = yield* db
    .select()
    .from(recordBlobs)
    .where(
      inArray(
        recordBlobs.recordId,
        found.map((row) => row.id),
      ),
    );
  const linked = Map.groupBy(links, (link) => link.recordId);
  const unnamed = found.filter(({ id, sha256s }) => {
    const known = new Set(linked.get(id)?.map((link) => link.sha256));
    return !sha256s.isSubsetOf(known);
  });
  const payloads = yield* payloadsOf(unnamed);
  const normalizers = yield* Normalizers;
  const judged = yield* Effect.forEach(unnamed, (row) => {
    const payload = nameReferences(payloads.get(row.id) ?? "", row.images);
    const { provider, conversationKey, recordKey, observedAt } = row;
    return Effect.map(
      skippedImages(normalizers[provider], conversationKey, {
        streamId: StreamId.make(row.streamId),
        recordKey: RecordKey.make(recordKey),
        observedAt: observedAt.toISOString(),
        payload,
      }),
      (skipped) => ({ ...row, payload, skipped }),
    );
  });
  const attached = yield* opensAttachment(judged.filter(({ skipped }) => skipped.size > 0));
  const wanted = judged.flatMap((row) => {
    const skipped = attached.has(row.id) ? new Set<string>() : row.skipped;
    return row.sha256s.isSubsetOf(skipped) ? [] : [{ ...row, skipped }];
  });
  for (const { id, payload: named } of wanted) {
    if (named !== payloads.get(id))
      yield* db
        .update(sourceRecords)
        .set({ payload: named, segmentRef: null })
        .where(eq(sourceRecords.id, id));
  }
  yield* linkFiles(wanted);
  const dirty = wanted.flatMap(({ provider, conversationKey }) =>
    conversationKey === null ? [] : [{ provider, conversationKey }],
  );
  yield* markDirty([
    ...new Map(dirty.map((row) => [streamKey(row.provider, row.conversationKey), row])).values(),
  ]);
  const named = new Set(found.flatMap((row) => [...row.sha256s]));
  const stored = new Set(found.map(refOf));
  const others = new Set(
    records
      .filter((record) => !stored.has(refOf(record)))
      .flatMap(({ images }) => images.map((image) => image.sha256))
      .filter((sha256) => !named.has(sha256)),
  );
  return {
    missing: yield* lackingFiles([...named]),
    unknown: [...others.difference(yield* heldFiles([...others]))],
  };
}, inTransaction);

export const tombstonesSince = Effect.fn("Ingest.tombstonesSince")(function* (
  since: string | undefined,
) {
  const db = yield* Db;
  // Replay the cursor millisecond so a deletion committed after the previous read is not lost.
  const rows = yield* db
    .select({
      provider: tombstones.provider,
      conversationKey: tombstones.conversationKey,
      deletedAt: tombstones.deletedAt,
    })
    .from(tombstones)
    .where(since === undefined ? undefined : sql`${tombstones.deletedAt} >= ${since}::timestamptz`);
  return rows.map((row): Tombstone => ({
    provider: row.provider,
    conversationKey: ConversationKey.make(row.conversationKey),
    deletedAt: row.deletedAt.toISOString(),
  }));
});
