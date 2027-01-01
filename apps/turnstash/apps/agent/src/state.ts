import type { Database } from "bun:sqlite";

import {
  batchLimits,
  encodedJsonBytes,
  ImageRecord,
  IngestBatchMetadata,
  WireRecord,
  type ProviderId,
  type RecordKey,
  type StreamId,
} from "@aqt/turnstash-core";
import { Context, Effect, Layer, Schema } from "effect";

import type { JsonlCheckpoint } from "./extract/jsonl.ts";
import type { ExtractionLimits, SkippedRecord } from "./extract/limits.ts";
import { outboxRecord } from "./payload.ts";
import { openSqlite, type SqliteRow, sqliteOperation } from "./sqlite.ts";

const streamColumns = `
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  last_scanned_at TEXT NOT NULL,
  fingerprint TEXT,
  prefix_hash TEXT,
  UNIQUE (provider, stream_id)
`;

const schema = `
CREATE TABLE IF NOT EXISTS streams (${streamColumns});
CREATE TABLE IF NOT EXISTS record_hashes (
  stream INTEGER NOT NULL,
  record_key TEXT NOT NULL,
  content_hash BLOB NOT NULL,
  PRIMARY KEY (stream, record_key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  record_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  redactions INTEGER NOT NULL,
  batch_id TEXT
);
CREATE INDEX IF NOT EXISTS outbox_batch ON outbox(batch_id);
CREATE INDEX IF NOT EXISTS outbox_record ON outbox(provider, stream_id, record_key);
CREATE TABLE IF NOT EXISTS outbox_rejections (
  outbox_id INTEGER PRIMARY KEY REFERENCES outbox(id) ON DELETE CASCADE,
  encoded_bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS skipped_records (
  provider TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  record_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (provider, stream_id, record_key)
);
CREATE TABLE IF NOT EXISTS outbox_batches (
  batch_id TEXT PRIMARY KEY,
  machine_id TEXT NOT NULL,
  agent_version TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tombstones (
  provider TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  PRIMARY KEY (provider, conversation_key)
);
CREATE TABLE IF NOT EXISTS commits (
  repo TEXT NOT NULL,
  sha TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY (repo, sha)
);
CREATE TABLE IF NOT EXISTS pending_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  record_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  images TEXT NOT NULL,
  lost INTEGER NOT NULL DEFAULT 0,
  UNIQUE (provider, stream_id, record_key)
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// Columns added after the first release. CREATE TABLE IF NOT EXISTS leaves existing tables as they
// were, so these are added on open when missing.
const addedColumns: ReadonlyArray<{ table: string; column: string; definition: string }> = [
  {
    table: "outbox_rejections",
    column: "reason",
    definition: "TEXT NOT NULL DEFAULT 'batch-limit'",
  },
  { table: "streams", column: "fingerprint", definition: "TEXT" },
  { table: "streams", column: "prefix_hash", definition: "TEXT" },
  { table: "outbox_rejections", column: "agent_version", definition: "TEXT" },
  { table: "record_hashes", column: "source_hash", definition: "TEXT" },
];

const OutboxRow = Schema.Struct({ ...WireRecord.fields, id: Schema.Natural });
const decodeOutboxRow = Schema.decodeUnknownSync(OutboxRow);
const decodeBatchRecords = Schema.decodeUnknownSync(Schema.Array(WireRecord));

/** A record whose images the server has yet to confirm. */
const PendingRecord = Schema.Struct({
  ...ImageRecord.fields,
  images: Schema.fromJsonString(ImageRecord.fields.images),
  id: Schema.Natural,
});
export type PendingRecord = typeof PendingRecord.Type;
const decodePendingRecords = Schema.decodeUnknownSync(Schema.Array(PendingRecord));

export const RejectionReason = Schema.Literals(["batch-limit", "refused", "read-limit"]);
export type RejectionReason = typeof RejectionReason.Type;

const RejectedRecord = Schema.Struct({
  provider: WireRecord.fields.provider,
  streamId: WireRecord.fields.streamId,
  recordKey: WireRecord.fields.recordKey,
  bytes: Schema.Natural,
  reason: RejectionReason,
});
const columns = `id, provider, stream_id AS streamId, record_key AS recordKey,
  content_hash AS contentHash, payload, observed_at AS observedAt, redactions`;

const unrejected = "id NOT IN (SELECT outbox_id FROM outbox_rejections)";

const columnsOf = (db: Database, table: string) =>
  db
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => row.name);

// Earlier agents kept every record's hash as text under the full path of its stream, in the table and again in
// its index. A record now names its stream by number, which takes about an eighth of the space.
const moveRecordHashes = (db: Database) => {
  const moved = db
    .transaction(() => {
      if (!columnsOf(db, "streams").includes("id")) {
        const kept = "provider, stream_id, byte_offset, last_scanned_at, fingerprint, prefix_hash";
        db.exec(`CREATE TABLE numbered_streams (${streamColumns})`);
        db.exec(`INSERT INTO numbered_streams (${kept}) SELECT ${kept} FROM streams`);
        db.exec("DROP TABLE streams");
        db.exec("ALTER TABLE numbered_streams RENAME TO streams");
      }
      if (columnsOf(db, "records").length === 0) return false;
      const move = db.query(
        "INSERT OR REPLACE INTO record_hashes (stream, record_key, content_hash) VALUES (?, ?, ?)",
      );
      const hashes = db.query<{ id: number; record_key: string; content_hash: string }, []>(
        "SELECT id, record_key, content_hash FROM records JOIN streams USING (provider, stream_id)",
      );
      for (const row of hashes.iterate())
        move.run(row.id, row.record_key, Buffer.from(row.content_hash, "hex"));
      db.exec("DROP TABLE records");
      db.exec("PRAGMA incremental_vacuum");
      return true;
    })
    .immediate();
  // The SQLite that Bun uses on macOS keeps the log after closing, at the size of the whole conversion.
  if (moved) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
};

const incrementalAutoVacuum = 2;

const make = Effect.fn("AgentState.make")(function* (path: string) {
  const db = yield* openSqlite(path, { readonly: false });
  yield* sqliteOperation("initialize", path, () => {
    db.exec("PRAGMA journal_mode = WAL");
    // Flushing every commit to the disk took most of a scan. A power cut can now lose the latest commits, never
    // part of one, so those files are scanned or sent again.
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(schema);
    db.transaction(() => {
      for (const { table, column, definition } of addedColumns) {
        if (!columnsOf(db, table).includes(column))
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    }).immediate();
    moveRecordHashes(db);
    // Earlier agents skipped every line over the send limit and moved their checkpoints past it. Most of
    // those lines now fit without their inline images, so their streams are read again once; records
    // already sent are recognised by hash and not sent again.
    db.transaction(() => {
      const first = db
        .query("INSERT OR IGNORE INTO meta (key, value) VALUES ('reread_skipped_records', '1')")
        .run();
      if (first.changes === 0) return;
      db.run(`UPDATE streams SET byte_offset = 0, prefix_hash = NULL, fingerprint = NULL
        WHERE (provider, stream_id) IN (SELECT provider, stream_id FROM skipped_records)`);
      db.run("DELETE FROM skipped_records");
    })();
    // Agents before 0.14 left images out and kept no list of them, so every session is read again once to find
    // them. Its records are recognised by hash and not sent again.
    db.transaction(() => {
      const first = db
        .query("INSERT OR IGNORE INTO meta (key, value) VALUES ('reread_images', '1')")
        .run();
      if (first.changes === 0) return;
      db.run("UPDATE streams SET byte_offset = 0, prefix_hash = NULL, fingerprint = NULL");
      db.run("UPDATE record_hashes SET source_hash = NULL");
    })();
  });
  // Delivered outbox payloads leave free pages behind, gigabytes after a first sync. Incremental
  // auto-vacuum lets markDelivered return them to the file system; an existing database needs one
  // VACUUM to switch modes. That VACUUM needs the lock and free disk space, so a failure is retried on
  // the next open instead of stopping the command.
  yield* sqliteOperation("enableIncrementalVacuum", path, () => {
    const autoVacuum = db.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get();
    if (autoVacuum?.auto_vacuum === incrementalAutoVacuum) return;
    db.exec("PRAGMA auto_vacuum = INCREMENTAL");
    db.exec("VACUUM");
  }).pipe(
    Effect.catchTag("SqliteError", (error) =>
      Effect.logWarning("Could not compact the agent state; retrying on the next run", error),
    ),
  );
  const operation =
    <Args extends ReadonlyArray<unknown>, A>(name: string, body: (...args: Args) => A) =>
    (...args: Args) =>
      sqliteOperation(name, path, () => body(...args)).pipe(Effect.withSpan(`AgentState.${name}`));

  const forgetBatch = (batchId: string) => {
    db.query("UPDATE outbox SET batch_id = NULL WHERE batch_id = ?").run(batchId);
    db.query("DELETE FROM outbox_batches WHERE batch_id = ?").run(batchId);
  };

  return {
    streamCheckpoint: operation(
      "streamCheckpoint",
      (provider: ProviderId, streamId: StreamId): JsonlCheckpoint => {
        const row = db
          .query<{ byteOffset: number; prefixHash: string | null }, [string, string]>(
            `SELECT byte_offset AS byteOffset, prefix_hash AS prefixHash
             FROM streams WHERE provider = ? AND stream_id = ?`,
          )
          .get(provider, streamId);
        return { byteOffset: row?.byteOffset ?? 0, prefixHash: row?.prefixHash ?? undefined };
      },
    ),
    fingerprints: operation("fingerprints", (provider: ProviderId) => {
      const rows = db
        .query<{ streamId: string; fingerprint: string }, [string]>(
          "SELECT stream_id AS streamId, fingerprint FROM streams WHERE provider = ? AND fingerprint IS NOT NULL",
        )
        .all(provider);
      return new Map(rows.map((row) => [row.streamId, row.fingerprint]));
    }),
    markScanned: operation(
      "markScanned",
      (provider: ProviderId, streamId: StreamId, fingerprint: string, scannedAt: string) => {
        db.query(
          `INSERT INTO streams (provider, stream_id, last_scanned_at, fingerprint) VALUES (?, ?, ?, ?)
           ON CONFLICT(provider, stream_id) DO UPDATE SET fingerprint = excluded.fingerprint`,
        ).run(provider, streamId, scannedAt, fingerprint);
      },
    ),
    knownHashes: operation(
      "knownHashes",
      (provider: ProviderId, streamId: StreamId, recordKeys: ReadonlyArray<RecordKey>) => {
        const rows = db
          .query<
            { recordKey: string; contentHash: string; sourceHash: string | null },
            [string, string, string]
          >(
            `SELECT record_key AS recordKey, lower(hex(content_hash)) AS contentHash, source_hash AS sourceHash
             FROM record_hashes
             WHERE stream = (SELECT id FROM streams WHERE provider = ? AND stream_id = ?)
             AND record_key IN (SELECT value FROM json_each(?))`,
          )
          .all(provider, streamId, JSON.stringify(recordKeys));
        return new Map(rows.map((row) => [row.recordKey, row]));
      },
    ),
    commitScan: operation(
      "commitScan",
      (
        provider: ProviderId,
        streamId: StreamId,
        checkpoint: JsonlCheckpoint,
        changed: ReadonlyArray<WireRecord>,
        scannedAt: string,
        skipped: ReadonlyArray<SkippedRecord> = [],
        sourceHashes: ReadonlyMap<RecordKey, string> = new Map(),
        withImages: ReadonlyArray<ImageRecord> = [],
      ) => {
        const upsertStream = db.query<
          { id: number },
          [string, string, number, string, string | null]
        >(
          `INSERT INTO streams (provider, stream_id, byte_offset, last_scanned_at, prefix_hash) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(provider, stream_id) DO UPDATE SET byte_offset = excluded.byte_offset, last_scanned_at = excluded.last_scanned_at, prefix_hash = excluded.prefix_hash
           RETURNING id`,
        );
        const upsertRecord = db.query(
          `INSERT INTO record_hashes (stream, record_key, content_hash) VALUES (?, ?, ?)
           ON CONFLICT(stream, record_key) DO UPDATE SET content_hash = excluded.content_hash`,
        );
        const saveSourceHash = db.query(
          "UPDATE record_hashes SET source_hash = ? WHERE stream = ? AND record_key = ?",
        );
        // Only the newest version of a record is worth sending. With two batches in flight, an
        // older version queued behind a newer one could otherwise reach the server last.
        const supersede = db.query(
          `DELETE FROM outbox WHERE provider = ? AND stream_id = ? AND record_key = ? AND batch_id IS NULL
           AND ${unrejected}`,
        );
        const enqueue = db.query(
          `INSERT INTO outbox (provider, stream_id, record_key, content_hash, payload, observed_at, redactions)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        const skip = db.query(
          "INSERT OR REPLACE INTO skipped_records (provider, stream_id, record_key, bytes) VALUES (?, ?, ?, ?)",
        );
        const unskip = db.query(
          "DELETE FROM skipped_records WHERE provider = ? AND stream_id = ? AND record_key = ?",
        );
        const forgetImages = db.query(
          "DELETE FROM pending_images WHERE provider = ? AND stream_id = ? AND record_key = ?",
        );
        const queueImages = db.query(
          "INSERT INTO pending_images (provider, stream_id, record_key, content_hash, images) VALUES (?, ?, ?, ?, ?)",
        );
        db.transaction(() => {
          const stream = upsertStream.get(
            provider,
            streamId,
            checkpoint.byteOffset,
            scannedAt,
            checkpoint.prefixHash ?? null,
          );
          if (stream === null) throw new Error("stream upsert returned no row");
          for (const { recordKey, bytes } of skipped)
            skip.run(provider, streamId, recordKey, bytes);
          for (const { recordKey, contentHash, payload, observedAt, redactions } of changed) {
            upsertRecord.run(stream.id, recordKey, Buffer.from(contentHash, "hex"));
            unskip.run(provider, streamId, recordKey);
            supersede.run(provider, streamId, recordKey);
            forgetImages.run(provider, streamId, recordKey);
            enqueue.run(
              provider,
              streamId,
              recordKey,
              contentHash,
              payload,
              observedAt,
              redactions,
            );
          }
          for (const { recordKey, contentHash, images } of withImages) {
            forgetImages.run(provider, streamId, recordKey);
            queueImages.run(provider, streamId, recordKey, contentHash, JSON.stringify(images));
          }
          for (const [recordKey, hash] of sourceHashes)
            saveSourceHash.run(hash, stream.id, recordKey);
        })();
      },
    ),
    // A record still in the outbox is not on the server, which could not say anything about its images.
    pendingImages: operation("pendingImages", (after: number, limit: number) =>
      decodePendingRecords(
        db
          .query<SqliteRow, [number, number]>(
            `SELECT id, provider, stream_id AS streamId, record_key AS recordKey,
               content_hash AS contentHash, images
             FROM pending_images WHERE id > ? AND NOT EXISTS (
               SELECT 1 FROM outbox WHERE outbox.provider = pending_images.provider
                 AND outbox.stream_id = pending_images.stream_id AND outbox.record_key = pending_images.record_key
                 AND outbox.content_hash = pending_images.content_hash)
             ORDER BY id LIMIT ?`,
          )
          .all(after, limit),
      ),
    ),
    settleImages: operation(
      "settleImages",
      (
        records: ReadonlyArray<{
          readonly id: number;
          /** The images that did not arrive. */
          readonly left: PendingRecord["images"];
          readonly lost: boolean;
        }>,
      ) => {
        const forget = db.query("DELETE FROM pending_images WHERE id = ?");
        const keep = db.query(
          "UPDATE pending_images SET images = ?, lost = lost OR ? WHERE id = ?",
        );
        db.transaction(() => {
          for (const { id, left, lost } of records)
            if (left.length === 0) forget.run(id);
            else keep.run(JSON.stringify(left), lost ? 1 : 0, id);
        })();
      },
    ),
    imageCounts: operation("imageCounts", () => {
      const countOf = (lost: number) =>
        db
          .query<{ n: number }, [number]>(
            `SELECT count(DISTINCT image.value ->> 'sha256') AS n
             FROM pending_images, json_each(images) AS image WHERE lost = ?`,
          )
          .get(lost)?.n ?? 0;
      return { waiting: countOf(0), lost: countOf(1) };
    }),
    pendingCount: operation(
      "pendingCount",
      () =>
        db.query<{ n: number }, []>(`SELECT count(*) AS n FROM outbox WHERE ${unrejected}`).get()
          ?.n ?? 0,
    ),
    pendingBytes: operation(
      "pendingBytes",
      () =>
        db
          .query<{ n: number | null }, []>(
            `SELECT sum(length(CAST(payload AS BLOB))) AS n FROM outbox WHERE ${unrejected}`,
          )
          .get()?.n ?? 0,
    ),
    claimBatch: operation(
      "claimBatch",
      (metadata: IngestBatchMetadata, options: Partial<ExtractionLimits> = {}) => {
        const { maxRecords, maxBytes } = { ...batchLimits, ...options };
        const envelope = encodedJsonBytes({ ...metadata, records: [] });
        const claim = db.transaction(() => {
          let bytes = envelope;
          const claimed: Array<number> = [];
          const records: Array<WireRecord> = [];
          // A cached statement left mid-iteration by an early break resumes after the break point on the next
          // claim, silently skipping the row that did not fit, so the candidates are read eagerly.
          const pending = db
            .query<SqliteRow, [number]>(
              `SELECT ${columns} FROM outbox WHERE batch_id IS NULL AND ${unrejected} ORDER BY id LIMIT ?`,
            )
            .all(maxRecords);
          const reject = db.query(
            "INSERT INTO outbox_rejections (outbox_id, encoded_bytes, reason) VALUES (?, ?, 'batch-limit')",
          );
          for (const row of pending) {
            const { id, ...queued } = decodeOutboxRow(row);
            const record = outboxRecord(queued);
            const recordBytes = encodedJsonBytes(record);
            if (envelope + recordBytes > maxBytes) {
              reject.run(id, envelope + recordBytes);
              continue;
            }
            const addedBytes = recordBytes + (claimed.length > 0 ? 1 : 0);
            if (bytes + addedBytes > maxBytes) break;
            claimed.push(id);
            records.push(record);
            bytes += addedBytes;
          }
          const mark = db.query("UPDATE outbox SET batch_id = ? WHERE id = ?");
          for (const id of claimed) mark.run(metadata.batchId, id);
          if (claimed.length > 0) {
            db.query(
              "INSERT INTO outbox_batches (batch_id, machine_id, agent_version) VALUES (?, ?, ?)",
            ).run(metadata.batchId, metadata.machineId, metadata.agentVersion);
          }
          return { ...metadata, records };
        });
        // Immediate, because a deferred transaction that reads before writing fails at once with
        // SQLITE_BUSY_SNAPSHOT when another sync commits in between, without waiting on busy_timeout.
        return claim.immediate();
      },
    ),
    // A batch left claimed by an interrupted run, or still in flight in a concurrent one. Unlike
    // claimBatch it never claims new records: once the other run delivers the batch, its id is spent,
    // and the server would acknowledge new records under it without storing them.
    resumeBatch: operation(
      "resumeBatch",
      (batchId: string, identity: Omit<IngestBatchMetadata, "batchId">) =>
        db.transaction(() => {
          const rows = db
            .query<SqliteRow, [string]>(
              `SELECT ${columns} FROM outbox WHERE batch_id = ? ORDER BY id`,
            )
            .all(batchId);
          if (rows.length === 0) return null;
          const saved = db
            .query<{ batchId: string; machineId: string; agentVersion: string }, [string]>(
              "SELECT batch_id AS batchId, machine_id AS machineId, agent_version AS agentVersion FROM outbox_batches WHERE batch_id = ?",
            )
            .get(batchId);
          return {
            ...Schema.decodeUnknownSync(IngestBatchMetadata)(saved ?? { batchId, ...identity }),
            records: decodeBatchRecords(rows).map(outboxRecord),
          };
        })(),
    ),
    pendingBatchId: operation(
      "pendingBatchId",
      () =>
        db
          .query<{ batchId: string }, []>(
            "SELECT batch_id AS batchId FROM outbox WHERE batch_id IS NOT NULL ORDER BY id LIMIT 1",
          )
          .get()?.batchId ?? null,
    ),
    releaseBatch: operation("releaseBatch", (batchId: string) =>
      db.transaction(forgetBatch)(batchId),
    ),
    rejectBatch: operation("rejectBatch", (batchId: string, agentVersion: string) =>
      db
        .transaction(() => {
          const reject = db.query(
            "INSERT OR REPLACE INTO outbox_rejections (outbox_id, encoded_bytes, reason, agent_version) VALUES (?, ?, 'refused', ?)",
          );
          const rows = db
            .query<SqliteRow, [string]>(`SELECT ${columns} FROM outbox WHERE batch_id = ?`)
            .all(batchId);
          for (const row of rows) {
            const { id, ...queued } = decodeOutboxRow(row);
            reject.run(id, encodedJsonBytes(outboxRecord(queued)), agentVersion);
          }
          forgetBatch(batchId);
        })
        .immediate(),
    ),
    // Puts refused records back in the outbox, or only those an agent other than `keepRefusedBy`
    // refused. A refused record whose newer version is already queued is dropped instead, so only the
    // newest version is ever sent. Size rejections stay: they fail the same way every time.
    retryRefused: operation("retryRefused", (keepRefusedBy?: string) => {
      const refused = `SELECT outbox_id FROM outbox_rejections WHERE reason = 'refused'
        AND (?1 IS NULL OR agent_version IS NOT ?1)`;
      return db.transaction((keep: string | null) => {
        db.query(
          `DELETE FROM outbox WHERE id IN (${refused}) AND EXISTS (
             SELECT 1 FROM outbox AS newer WHERE newer.provider = outbox.provider
               AND newer.stream_id = outbox.stream_id AND newer.record_key = outbox.record_key
               AND newer.id > outbox.id)`,
        ).run(keep);
        return db.query(`DELETE FROM outbox_rejections WHERE outbox_id IN (${refused})`).run(keep)
          .changes;
      })(keepRefusedBy ?? null);
    }),
    rejectedRecords: operation("rejectedRecords", () => {
      const rows = db
        .query<SqliteRow, []>(
          `SELECT o.provider, o.stream_id AS streamId, o.record_key AS recordKey,
             r.encoded_bytes AS bytes, r.reason FROM outbox o JOIN outbox_rejections r ON r.outbox_id = o.id
           UNION ALL
           SELECT provider, stream_id AS streamId, record_key AS recordKey, bytes, 'read-limit' AS reason
             FROM skipped_records`,
        )
        .all();
      return Schema.decodeUnknownSync(Schema.Array(RejectedRecord))(rows);
    }),
    markDelivered: operation("markDelivered", (batchId: string) => {
      db.transaction(() => {
        db.query("DELETE FROM outbox WHERE batch_id = ?").run(batchId);
        db.query("DELETE FROM outbox_batches WHERE batch_id = ?").run(batchId);
      })();
      db.exec("PRAGMA incremental_vacuum");
    }),
    addTombstones: operation(
      "addTombstones",
      (rows: ReadonlyArray<{ provider: ProviderId; conversationKey: string }>) => {
        const insert = db.query(
          "INSERT OR IGNORE INTO tombstones (provider, conversation_key) VALUES (?, ?)",
        );
        return db.transaction(() => {
          let added = 0;
          for (const row of rows) added += insert.run(row.provider, row.conversationKey).changes;
          return added;
        })();
      },
    ),
    tombstonedKeys: operation("tombstonedKeys", (provider: ProviderId) => {
      const rows = db
        .query<{ key: string }, [string]>(
          "SELECT conversation_key AS key FROM tombstones WHERE provider = ?",
        )
        .all(provider);
      return new Set(rows.map((row) => row.key));
    }),
    commitFingerprints: operation("commitFingerprints", (repo: string) => {
      const rows = db
        .query<{ sha: string; fingerprint: string }, [string]>(
          "SELECT sha, fingerprint FROM commits WHERE repo = ?",
        )
        .all(repo);
      return new Map(rows.map((row) => [row.sha, row.fingerprint]));
    }),
    rememberCommits: operation(
      "rememberCommits",
      (
        repo: string,
        rows: ReadonlyArray<{ readonly sha: string; readonly fingerprint: string }>,
      ) => {
        const upsert = db.query(
          "INSERT INTO commits (repo, sha, fingerprint) VALUES (?, ?, ?) ON CONFLICT(repo, sha) DO UPDATE SET fingerprint = excluded.fingerprint",
        );
        db.transaction(() => {
          for (const row of rows) upsert.run(repo, row.sha, row.fingerprint);
        })();
      },
    ),
    getMeta: operation(
      "getMeta",
      (key: string) =>
        db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)
          ?.value ?? null,
    ),
    setMeta: operation("setMeta", (key: string, value: string) => {
      db.query(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(key, value);
    }),
  };
});

export type Interface = Effect.Success<ReturnType<typeof make>>;
export class Service extends Context.Service<Service, Interface>()("@turnstash/AgentState") {}
export const layer = (path: string) => Layer.effect(Service, make(path));
export * as AgentState from "./state.ts";
