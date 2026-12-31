import { expect } from "bun:test";
import { zstdCompressSync } from "node:zlib";

import { asc, sql } from "drizzle-orm";
import { Deferred, Effect, Exit, Fiber } from "effect";

import { Db, inTransaction, migrationsFolder } from "../src/db/client.ts";
import { sourceRecords } from "../src/db/schema.ts";
import { migrationLock, unpackSegments } from "../src/db/unpack.ts";
import { dbTest, ingest, wireRecord } from "./support.ts";

// The tables as versions 0.11 to 0.13 left them, until the test is over.
const packedSchema = Effect.gen(function* () {
  const db = yield* Db;
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* db.execute(sql`TRUNCATE source_records CASCADE`);
      yield* db.execute(sql`DROP INDEX IF EXISTS source_records_unsealed`);
      yield* db.execute(sql`ALTER TABLE source_records DROP COLUMN IF EXISTS segment_ref CASCADE`);
      yield* db.execute(sql`ALTER TABLE source_records ALTER COLUMN payload SET NOT NULL`);
      yield* db.execute(sql`DROP TABLE IF EXISTS record_segments`);
    }).pipe(Effect.orDie),
  );
  const file = `${migrationsFolder}/20261117123327_record_segments/migration.sql`;
  const migration = yield* Effect.promise(() => Bun.file(file).text());
  for (const statement of migration.split("--> statement-breakpoint"))
    yield* db.execute(sql.raw(statement));
});

dbTest(
  "packed records come back as they were, and a damaged segment is kept until it can be read",
  function* () {
    const db = yield* Db;
    yield* packedSchema;
    const records = [1, 2, 3].flatMap((session) =>
      [0, 1].map((line) =>
        wireRecord(
          "claude",
          `fixture/jsonl/projects/slug/${session}0000000-0000-4000-8000-000000000000.jsonl`,
          String(line),
          JSON.stringify({ type: "user", text: `${session} \u{1F5FC} "line" ${line}` }),
        ),
      ),
    );
    yield* ingest(records);
    const stored = db
      .select({ id: sourceRecords.id, payload: sourceRecords.payload })
      .from(sourceRecords)
      .orderBy(asc(sourceRecords.id));
    const before = yield* stored;
    const pack = (rows: typeof before) =>
      zstdCompressSync(JSON.stringify(rows.map(({ id, payload }) => [id, payload])));
    const segments = [0, 1, 2].map((index) => before.slice(index * 2, index * 2 + 2));
    for (const [index, rows] of segments.entries()) {
      // The first is whole, the second is not zstd and the third lacks a record.
      const data = [pack(rows), Buffer.from("broken"), pack(rows.slice(1))][index];
      yield* db.execute(sql`INSERT INTO record_segments (id, provider, conversation_key, data, records)
        VALUES (${index + 1}, 'claude', 'any', ${data}, 2)`);
      yield* db.execute(sql`UPDATE source_records SET payload = NULL, segment_ref = ${index + 1}
        WHERE id = ANY(${sql.param(rows.map(({ id }) => id))}::bigint[])`);
    }

    expect(Exit.isFailure(yield* unpackSegments(db).pipe(Effect.exit))).toBe(true);
    const partly = yield* stored;
    expect(partly.slice(0, 2)).toEqual(segments[0]!);
    expect(partly.slice(2).filter(({ payload }) => payload !== null)).toEqual([]);
    expect(
      yield* db.execute(sql`SELECT id::int FROM record_segments ORDER BY id`, "objects"),
    ).toEqual([{ id: 2 }, { id: 3 }]);

    for (const index of [1, 2])
      yield* db.execute(
        sql`UPDATE record_segments SET data = ${pack(segments[index]!)} WHERE id = ${index + 1}`,
      );
    yield* unpackSegments(db);
    expect(yield* stored).toEqual(before);
    expect(yield* db.execute(sql`SELECT id FROM record_segments`, "objects")).toEqual([]);
  },
);

dbTest("a server that starts while another one drops the segments starts too", function* () {
  const db = yield* Db;
  yield* packedSchema;
  const dropped = yield* Deferred.make<void>();
  const other = yield* inTransaction(
    Effect.gen(function* () {
      const tx = yield* Db;
      yield* tx.execute(sql`SELECT pg_advisory_xact_lock(${migrationLock})`);
      yield* tx.execute(sql`DROP TABLE record_segments CASCADE`);
      yield* Deferred.succeed(dropped, undefined);
      yield* Effect.sleep("300 millis");
    }),
  ).pipe(Effect.forkScoped);
  yield* Deferred.await(dropped);
  yield* unpackSegments(db);
  yield* Fiber.join(other);
});
