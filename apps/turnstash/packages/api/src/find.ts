import { NulFreeString, ProviderId, Role, Uuid } from "@aqt/turnstash-core";
import { Schema } from "effect";

import { DateBoundary, Iso } from "./schemas.ts";

const Words = NulFreeString.check(
  Schema.isMaxLength(2000),
  Schema.makeFilter((value) => value.trim().length > 0 || "must not be empty"),
);
const isDate = Schema.is(DateBoundary);
const Since = Schema.String.check(
  Schema.makeFilter((value) => isDate(value) || "must be a date such as 2026-10-01"),
);
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Position = Schema.Natural.check(Schema.isLessThanOrEqualTo(2_147_483_647));

export const findLimits = { sessions: 10, bytes: 8_000 } as const;
export const readLimits = { items: 50, bytes: 30_000 } as const;

// The server lowers a limit that is too high: Codex hides a schema's maximum from the model, which then guesses.
export const FindInput = Schema.Struct({
  query: Words,
  project: Schema.optionalKey(Words),
  machine: Schema.optionalKey(Words),
  since: Schema.optionalKey(Since),
  limit: Schema.optionalKey(Count),
});
export type FindInput = typeof FindInput.Type;

export const FindQuery = Schema.Struct({
  ...FindInput.fields,
  /** The provider's ids, separated by spaces, of the session that asks. It is left out with its subagents. */
  asking: Schema.optionalKey(Words),
});
export type FindQuery = typeof FindQuery.Type;

export const TextSource = Schema.Literals([
  "user message",
  "reply",
  "command",
  "failed output",
  "output",
  "reasoning",
]);
export type TextSource = typeof TextSource.Type;

export const FindHit = Schema.Struct({
  session: Uuid,
  position: Position,
  parent: Schema.NullOr(Uuid),
  provider: ProviderId,
  project: Schema.NullOr(Schema.String),
  machines: Schema.Array(Schema.String),
  date: Iso,
  request: Schema.String,
  source: TextSource,
  excerpt: Schema.String,
  outcome: Schema.NullOr(Schema.String),
  commits: Schema.Array(Schema.String),
  pullRequests: Schema.Array(Schema.String),
});
export type FindHit = typeof FindHit.Type;

export const FindResult = Schema.Struct({
  hits: Schema.Array(FindHit),
  /** Machines that have not synced for days, whose latest sessions are missing. */
  staleMachines: Schema.Array(Schema.Struct({ name: Schema.String, lastSeenAt: Iso })),
});
export type FindResult = typeof FindResult.Type;

const readFields = {
  /** The page around this position. Without a position the page is the end of the session. */
  position: Schema.optionalKey(Position),
  before: Schema.optionalKey(Position),
  after: Schema.optionalKey(Position),
  limit: Schema.optionalKey(Count),
  /** Continues the cut text of the item at `position`. */
  textOffset: Schema.optionalKey(Position),
};
const onePlace = Schema.makeFilter(
  (query: {
    readonly position?: number;
    readonly before?: number;
    readonly after?: number;
    readonly textOffset?: number;
  }) =>
    [query.position, query.before, query.after].filter((value) => value !== undefined).length > 1
      ? "Pass only one of position, before and after."
      : query.textOffset !== undefined && query.position === undefined
        ? "textOffset needs the position of the item it continues."
        : undefined,
);

export const ReadQuery = Schema.Struct(readFields).check(onePlace);
export type ReadQuery = typeof ReadQuery.Type;

export const ReadInput = Schema.Struct({
  session: Uuid,
  ...readFields,
}).check(onePlace);
export type ReadInput = typeof ReadInput.Type;

export const ReadItem = Schema.Struct({
  position: Position,
  role: Role,
  at: Iso,
  text: Schema.String,
  /** Where to continue, and how much is left, when the text is cut. */
  nextOffset: Schema.optionalKey(Position),
  remaining: Schema.optionalKey(Position),
});
export type ReadItem = typeof ReadItem.Type;

export const ReadResult = Schema.Struct({
  session: Uuid,
  title: Schema.NullOr(Schema.String),
  project: Schema.NullOr(Schema.String),
  items: Schema.Array(ReadItem),
  /** Pass as `before` and `after` for the neighbouring pages. Null at the start and the end. */
  previous: Schema.NullOr(Position),
  next: Schema.NullOr(Position),
});
export type ReadResult = typeof ReadResult.Type;
