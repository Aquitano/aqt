import { type SQL, sql } from "drizzle-orm";

// `build | tail` succeeds and still prints why the build failed, so output counts as an error when it has an error
// word followed by a colon, or a common shell message.
const errorText = String.raw`(error|exception|fatal|fail|failed|panic)(\]| [a-z]+\d+|\[\w+\])?: |traceback|no such file|command not found|permission denied|access is denied|connection refused`;
// What find and read print repeats the errors of other sessions.
const lookupText = String.raw`(^|\n)(1\. )?session [0-9a-f]{8}-|\{"session":"[0-9a-f]{8}-`;

/** The condition of the index tool_executions_bm25, which Postgres uses only for this exact text. */
export const isSearchedOutput = (table: SQL) =>
  sql`(${table}.status = 'error' or (${table}.output ~* ${sql.raw(`'${errorText}'`)} and ${table}.output !~ ${sql.raw(`'${lookupText}'`)}))`;

const [error, lookup] = [new RegExp(errorText, "i"), new RegExp(lookupText)];
export const namesError = (output: string) => error.test(output);
export const showsError = (output: string) => namesError(output) && !lookup.test(output);
