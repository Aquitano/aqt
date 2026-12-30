import {
  MessageView,
  providerIds,
  type ProviderId,
  SearchCursor,
  SearchOrder,
  Uuid,
} from "@aqt/turnstash-api";
import { Option, Schema } from "effect";

import type { BurnMode, FutureUsage } from "./limits-model";
import { isPeriodId, type PeriodId } from "./period";

export const roles = MessageView.fields.role.literals;

const UrlSearch = Schema.Record(Schema.String, Schema.Json);
export const decodeUrlSearch = Schema.decodeUnknownSync(UrlSearch);
const decodeScalar = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
);
const stringValue = (value: Schema.Json | undefined): string | undefined =>
  Option.match(decodeScalar(value), { onNone: () => undefined, onSome: String });

export interface SearchState {
  readonly q?: string | undefined;
  readonly period?: PeriodId | undefined;
  readonly provider?: ProviderId | undefined;
  readonly projectKey?: string | undefined;
  readonly role?: MessageView["role"] | undefined;
  readonly machineId?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly hit?: string | undefined;
  readonly order?: typeof SearchOrder.Type | undefined;
  readonly group?: "session" | undefined;
  readonly cursor?: string | undefined;
}

const isUuid = Schema.is(Uuid);
const isOrder = Schema.is(SearchOrder);
const isCursor = Schema.is(SearchCursor);

export const parseSearchState = (search: typeof UrlSearch.Type): SearchState => {
  const period = stringValue(search.period);
  const provider = stringValue(search.provider);
  const cursor = stringValue(search.cursor);
  return {
    q: stringValue(search.q)?.trim(),
    period: period !== undefined && isPeriodId(period) ? period : undefined,
    provider: providerIds.find((value) => value === provider),
    projectKey: stringValue(search.projectKey),
    role: roles.find((value) => value === search.role),
    machineId: isUuid(search.machineId) ? search.machineId : undefined,
    hit: isUuid(search.hit) ? search.hit : undefined,
    conversationId: isUuid(search.conversationId) ? search.conversationId : undefined,
    order: isOrder(search.order) ? search.order : undefined,
    group: search.group === "session" ? search.group : undefined,
    cursor: isCursor(cursor) ? cursor : undefined,
  };
};

const boundedText = (text: string | undefined, max: number) =>
  text !== undefined && text !== "" && text.length <= max && !text.includes("\u0000")
    ? text
    : undefined;

export interface ConversationListSearch {
  readonly q?: string | undefined;
  readonly projectKey?: string | undefined;
}

export const parseConversationListSearch = (
  search: typeof UrlSearch.Type,
): ConversationListSearch => ({
  q: boundedText(stringValue(search.q)?.trim(), 1024),
  projectKey: boundedText(stringValue(search.projectKey), 4096),
});

export interface ConversationSearch {
  readonly message?: string | undefined;
  readonly q?: string | undefined;
  readonly invalidMessage?: true | undefined;
}

export const parseConversationSearch = (search: typeof UrlSearch.Type): ConversationSearch => {
  const message = boundedText(stringValue(search.message), 4096);
  const q = stringValue(search.q);
  return {
    message,
    invalidMessage: search.message !== undefined && message === undefined ? true : undefined,
    q: q === undefined || q.length > 1024 ? undefined : q,
  };
};

export const highlightSegments = (text: string, query: string) => {
  const terms = [
    ...new Set(
      Array.from(query.matchAll(/"([^"]+)"|(\S+)/g), (match) => match[1] ?? match[2] ?? "").filter(
        (term) => term !== "" && term !== "OR" && !term.startsWith("-"),
      ),
    ),
  ].sort((left, right) => right.length - left.length);
  if (terms.length === 0) return [{ text, matched: false }];
  const matcher = new RegExp(
    terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "giu",
  );
  const segments: Array<{ readonly text: string; readonly matched: boolean }> = [];
  let start = 0;
  for (const match of text.matchAll(matcher)) {
    if (match.index > start)
      segments.push({ text: text.slice(start, match.index), matched: false });
    segments.push({ text: match[0], matched: true });
    start = match.index + match[0].length;
  }
  if (start < text.length) segments.push({ text: text.slice(start), matched: false });
  return segments;
};

export interface LimitsSearch {
  /** Keyed by provider, or by accountKey where the provider has several accounts, like selectionProvider. */
  readonly windows?: Readonly<Record<string, number>> | undefined;
  readonly selectionProvider?: string | undefined;
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly provider?: ProviderId | undefined;
  readonly week?: number | undefined;
  readonly view?: "remaining" | "drain" | undefined;
  readonly burn?: BurnMode | undefined;
  readonly future?: FutureUsage | undefined;
}

const decodeWindows = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Number));

const isCardKey = (value: string) =>
  providerIds.some((provider) => provider === value.split(":")[0]);

export const parseLimitsSearch = (search: typeof UrlSearch.Type): LimitsSearch => {
  const week = Number(stringValue(search.week));
  const rawWindows = Option.getOrUndefined(decodeWindows(search.windows));
  const windows = Object.fromEntries(
    Object.entries(rawWindows ?? {}).filter(
      ([key, minutes]) =>
        isCardKey(key) && Number.isInteger(minutes) && minutes > 0 && minutes <= 525_600,
    ),
  );
  const from = Number(stringValue(search.from));
  const to = Number(stringValue(search.to));
  const selectionProvider = stringValue(search.selectionProvider);
  const validSelection =
    selectionProvider !== undefined &&
    isCardKey(selectionProvider) &&
    Number.isSafeInteger(from) &&
    Number.isSafeInteger(to) &&
    from >= 0 &&
    to > from &&
    to <= 8_640_000_000_000_000;
  return {
    provider: providerIds.find((value) => value === search.provider),
    ...(Object.keys(windows).length > 0 ? { windows } : {}),
    ...(validSelection ? { selectionProvider, from, to } : {}),
    week: Number.isInteger(week) && week <= 0 && week >= -5200 ? week : undefined,
    view: search.view === "drain" ? "drain" : undefined,
    burn: (["window", "6h", "3h", "1h"] as const).find((value) => value === search.burn),
    future: (["same", "half", "double", "none"] as const).find((value) => value === search.future),
  };
};
