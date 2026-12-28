import { Cause, type Duration, Effect, Schedule } from "effect";

import { failureSummary } from "./db/errors.ts";

/** Repeats a task until the scope closes. A run that fails is logged and the next one still happens. */
export const repeatInBackground = <A, E, R>(
  task: Effect.Effect<A, E, R>,
  every: Duration.Input,
  failure: string,
  log: typeof Effect.logError = Effect.logError,
) =>
  task.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) => log(failure, failureSummary(cause)),
    ),
    Effect.repeat(Schedule.spaced(every)),
    Effect.forkScoped,
  );
