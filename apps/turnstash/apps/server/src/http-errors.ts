import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlError } from "effect/sql/SqlError";

import { FileError } from "./blobs.ts";
import { failureSummary } from "./db/errors.ts";

// Deadlines, lost connections and exhausted server resources (SQLSTATE class 53) are the database being
// unavailable, not the request being wrong.
const unavailable = new Set(["StatementTimeoutError", "ConnectionError"]);
const isUnavailable = ({ reason, sqlState }: ReturnType<typeof failureSummary>) =>
  unavailable.has(reason) || sqlState?.startsWith("53") === true;

/** A folder that is full or gone is the same to an agent: it keeps what it has and sends it later. */
export const fileFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchIf(Schema.is(FileError), (error) =>
      Effect.logError("a file could not be written", error).pipe(
        Effect.as(HttpServerResponse.empty({ status: 503 })),
      ),
    ),
  );

const isDatabaseError = Schema.is(Schema.Union([EffectDrizzleQueryError, SqlError]));
export const databaseFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchIf(isDatabaseError, (error) => {
      const summary = failureSummary(error);
      return Effect.logError("database request failed", summary).pipe(
        Effect.as(
          HttpServerResponse.empty({
            status: isUnavailable(summary) ? 503 : 500,
          }),
        ),
      );
    }),
  );
