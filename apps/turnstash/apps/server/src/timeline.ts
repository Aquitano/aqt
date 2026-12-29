import {
  BadRequest,
  NotFound,
  TimelineChanged,
  TimelinePage,
  type TimelineQuery,
} from "@aqt/turnstash-api";
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { Db } from "./db/client.ts";

const read = Schema.decodeUnknownEffect(
  Schema.Struct({ ...TimelinePage.fields, found: Schema.Boolean }),
);

// Argus reads this without opening the transcript. A page and its version must see the
// same prices, even when a catalog is activated during the read.
export const getTimeline = Effect.fn("Conversations.timeline")(function* (
  id: string,
  { cursor, expectedVersion, limit = 50 }: TimelineQuery,
) {
  const db = yield* Db;
  const anchor =
    cursor === undefined ? sql`0` : sql`(SELECT pos FROM ordered WHERE event_id = ${cursor})`;
  const [row] = yield* db.execute(
    sql`
      WITH events AS (
        SELECT 'request:' || r.id AS event_id, 'request' AS kind, r.request_key AS sort_key,
          r.requested_at AS at, r.model_id, v.cost_usd,
          lag(r.model_id) OVER (ORDER BY r.requested_at, r.request_key COLLATE "C") AS previous,
          NULL::text AS name, NULL::text AS status
        FROM model_requests r
        LEFT JOIN valuations v ON v.request_id = r.id AND v.active
        WHERE r.conversation_id = ${id}
        UNION ALL
        SELECT 'tool:' || id, 'tool', tool_key, coalesce(started_at, ended_at),
          NULL, NULL, NULL, name, status::text
        FROM tool_executions WHERE conversation_id = ${id}
      ), ordered AS (
        SELECT *, row_number() OVER chronology AS pos,
          coalesce(sum(cost_usd) OVER chronology, 0) AS spent
        FROM events
        WINDOW chronology AS (ORDER BY at NULLS LAST, kind COLLATE "C", sort_key COLLATE "C")
      ), start AS (SELECT ${anchor} AS pos)
      SELECT (SELECT pos IS NOT NULL FROM start) AS found, count(*)::int AS "totalEvents",
        md5(coalesce(string_agg((event_id, at, model_id, cost_usd, name, status)::text, '' ORDER BY pos), '')) AS version,
        CASE WHEN count(*) > (SELECT pos FROM start) + ${limit}
          THEN max(event_id) FILTER (WHERE pos = (SELECT pos FROM start) + ${limit}) END AS "nextCursor",
        coalesce(json_agg(json_build_object(
          'kind', kind, 'timestamp', to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'modelId', model_id, 'previousModelId', CASE WHEN previous <> model_id THEN previous END,
          'toolName', name, 'toolStatus', status,
          'costUsd', cost_usd, 'cumulativeCostUsd', spent
        ) ORDER BY pos) FILTER (WHERE pos > (SELECT pos FROM start)
          AND pos <= (SELECT pos FROM start) + ${limit}), '[]') AS items
      FROM ordered
      HAVING EXISTS (SELECT 1 FROM conversations WHERE id = ${id})`,
    "objects",
  );
  if (row === undefined) return yield* new NotFound({ entity: "conversation", id });
  const { found, ...page } = yield* read(row).pipe(Effect.orDie);
  if (expectedVersion !== undefined && expectedVersion !== page.version)
    return yield* new TimelineChanged();
  if (!found) return yield* new BadRequest({ message: "Unknown timeline cursor" });
  return page;
});
