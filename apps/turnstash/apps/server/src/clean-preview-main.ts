import { normalizers } from "@aqt/turnstash-providers";
import { BunRuntime } from "@effect/platform-bun";
import { sql } from "drizzle-orm";
import { Console, Effect, Layer, Struct } from "effect";

import { cleanedKinds, cleanIdle } from "./clean.ts";
import { ServerConfigLive } from "./config.ts";
import { Db, DbLive, PgLive } from "./db/client.ts";
import { sourceRecords } from "./db/schema.ts";
import { normalizersLayer } from "./registry.ts";

const days = Number(Bun.argv[2] ?? 14);
if (!Number.isInteger(days) || days < 1)
  throw new Error("Pass the number of idle days, such as 14");

const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
const line = (name: string, places: string, text: string, disk: string) =>
  `${name.padEnd(58)}${places.padStart(8)}${text.padStart(12)}${disk.padStart(16)}`;

BunRuntime.runMain(
  Effect.gen(function* () {
    const { sessions, failed, ...kinds } = yield* cleanIdle(days, { preview: true });
    const { reads, output, internal } = kinds;
    // Postgres compresses long records, so what goes frees less than its length.
    const [stored] = yield* (yield* Db).execute<{ share: number | null }>(
      sql`SELECT sum(pg_column_size(payload))::float8 / sum(octet_length(payload)) AS share
        FROM ${sourceRecords} WHERE octet_length(payload) > 2048`,
      "objects",
    );
    const share = stored?.share ?? 1;
    const rows = [
      ...Struct.keys(cleanedKinds).map((kind) => ({
        name: cleanedKinds[kind],
        items: kinds[kind].items,
        bytes: kinds[kind].bytes,
      })),
      {
        name: "Together",
        items: reads.items + output.items + internal.items,
        bytes: reads.bytes + output.bytes + internal.bytes,
      },
    ];
    yield* Console.log(
      [
        `${sessions} sessions idle for ${days} days have something to remove. Nothing was changed.`,
        "",
        line("", "places", "text", "on disk, about"),
        ...rows.map(({ name, items, bytes }) =>
          line(name, String(items), mb(bytes), mb(bytes * share)),
        ),
        "",
        ...(failed > 0
          ? [`${failed} sessions could not be checked and would stay as they are.`]
          : []),
        "Prompts, replies, edits, failed calls, output that names an error, costs and usage stay.",
        `To remove this for good, set CLEAN_AFTER_DAYS=${days} and restart the server.`,
      ].join("\n"),
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        DbLive.pipe(Layer.provideMerge(PgLive), Layer.provide(ServerConfigLive)),
        normalizersLayer(normalizers),
      ),
    ),
  ),
);
