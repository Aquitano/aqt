import { parseArgs } from "node:util";

import { BunRuntime } from "@effect/platform-bun";
import { Effect, Layer } from "effect";

import { compactTranscripts, restoreTranscripts } from "./compact.ts";
import { ServerConfigLive } from "./config.ts";
import { DbLive, PgLive } from "./db/client.ts";

const { values } = parseArgs({
  options: {
    "older-than": { type: "string" },
    restore: { type: "boolean" },
    limit: { type: "string" },
    apply: { type: "boolean" },
    help: { type: "boolean" },
  },
});
const days = values["older-than"];
const apply = values.apply ?? false;
const limit = values.limit === undefined ? undefined : Number(values.limit);
const positive = (text: string) => /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text));
const usage = `Usage: compact (--older-than DAYS | --restore) [--limit N] [--apply]
Count eligible sealed, unbookmarked conversations. With --apply, compress the transcript
bodies in PostgreSQL and remove them from full-text search. Opening them still works.
--restore selects compacted conversations and --apply restores them to search.
--limit N stops after changing N conversations. The preview counts all candidates.`;

if (values.help) console.log(usage);
else if (
  (days === undefined) !== !!values.restore ||
  (days !== undefined && (!positive(days) || Number(days) > 36500)) ||
  (values.limit !== undefined && !positive(values.limit))
) {
  console.error(usage);
  process.exitCode = 1;
} else {
  BunRuntime.runMain(
    Effect.gen(function* () {
      const result =
        days === undefined
          ? yield* restoreTranscripts(apply, limit)
          : yield* compactTranscripts(Number(days), apply, limit);
      yield* Effect.logInfo(
        apply ? "Transcript maintenance finished" : "Preview only. Use --apply to write.",
        result,
      );
    }).pipe(Effect.provide(DbLive.pipe(Layer.provide(PgLive), Layer.provide(ServerConfigLive)))),
  );
}
