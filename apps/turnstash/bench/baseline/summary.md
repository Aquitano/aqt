# Turnstash benchmark, 2026-12-07T20:26:13.047Z

Host: 8 CPUs, 25 GB RAM, load 8.64 10.54 11.59 at start. Every number below was measured in this run unless the column says otherwise.

## Dataset

1.71 GB of JSONL, 746602 records, 1738 conversations, 188304 priced requests (Claude 330183 records, Codex 416419). Largest: codex 127 MB, claude 110 MB, claude 26 MB, claude 21 MB, codex 20 MB. Windows end at the dataset anchor 2026-12-07T20:25:52.545Z, 0 minutes before the run started.

## Checks

| check                               | expected | actual | ok  |
| ----------------------------------- | -------- | ------ | --- |
| source_records = generated lines    | 746602   | 746602 | yes |
| conversations = generated sessions  | 1738     | 1738   | yes |
| model_requests = generated requests | 188304   | 188304 | yes |
| unpriced requests                   | 0        | 0      | yes |
| conversations failing to normalize  | 0        | 0      | yes |

## Sync and drain

Server idle RSS after startup: 118 MB.

| round                         | agent wall s | agent peak MB | agent CPU s | server peak MB (sync) | drain s after sync | drain   | server peak MB (drain) | server CPU s | postgres CPU s | postgres anon MB | visible in /api/stats s |
| ----------------------------- | ------------ | ------------- | ----------- | --------------------- | ------------------ | ------- | ---------------------- | ------------ | -------------- | ---------------- | ----------------------- |
| first sync                    | 516.8        | 228           | 353.1       | 533                   | 179.4              | drained | 590                    | 362.5        | 437.7          | 222              | n/a                     |
| incremental A                 | 6.7          | 132           | 6.0         | 175                   | 18.3               | drained | 575                    | 6.9          | 5.3            | 194              | 24.3                    |
| incremental B (reads running) | 2.3          | 148           | 3.0         | 307                   | 16.1               | drained | 561                    | 12.0         | 21.8           | 224              | 18.4                    |

## Before the reads

Autovacuum state when the first drain finished:

| table           | live   | dead | modified since analyze | last analyze                  | last vacuum                   |
| --------------- | ------ | ---- | ---------------------- | ----------------------------- | ----------------------------- |
| conversations   | 1741   | 0    | 180                    | 2026-12-07 20:37:12.572486+00 | 2026-12-07 20:36:12.507945+00 |
| messages        | 442864 | 0    | 0                      | 2026-12-07 20:38:23.283895+00 | 2026-12-07 20:38:20.38022+00  |
| model_requests  | 188304 | 645  | 344                    | 2026-12-07 20:38:16.619909+00 | 2026-12-07 20:38:15.907548+00 |
| source_records  | 742069 | 0    | 4602                   | 2026-12-07 20:35:22.671126+00 | 2026-12-07 20:35:20.951256+00 |
| tool_executions | 155916 | 0    | 641                    | 2026-12-07 20:38:15.086857+00 | 2026-12-07 20:38:13.512116+00 |
| valuations      | 188304 | 0    | 39798                  | 2026-12-07 20:37:24.351872+00 | 2026-12-07 20:37:23.856228+00 |

`VACUUM (ANALYZE)` took 4.797 s before the reads, to match a database autovacuum has kept up with.

## Reads, idle worker

| endpoint              | window | requests in window | n   | errors | first ms | p50 ms | p95 ms | max ms |
| --------------------- | ------ | ------------------ | --- | ------ | -------- | ------ | ------ | ------ |
| /api/stats            | 30m    | 272                | 10  | 0      | 134      | 101    | 124    | 124    |
| /api/stats/overall    | 30m    | 272                | 10  | 0      | 15       | 8      | 10     | 10     |
| /api/stats/daily      | 30m    | 272                | 10  | 0      | 10       | 8      | 10     | 10     |
| /api/limits/drain     | 30m    | 272                | 10  | 0      | 19       | 12     | 16     | 16     |
| /api/limits/overview  | 30m    | 272                | 10  | 0      | 84       | 53     | 82     | 82     |
| turnstash stats (CLI) | 30m    | 272                | 10  | 0      | 610      | 796    | 870    | 870    |
| /api/stats            | today  | 7766               | 10  | 0      | 395      | 349    | 400    | 400    |
| /api/stats/overall    | today  | 7766               | 10  | 0      | 97       | 82     | 97     | 97     |
| /api/stats/daily      | today  | 7766               | 10  | 0      | 76       | 90     | 107    | 107    |
| /api/limits/drain     | today  | 7766               | 10  | 0      | 106      | 71     | 121    | 121    |
| /api/limits/overview  | today  | 7766               | 10  | 0      | 88       | 78     | 163    | 163    |
| turnstash stats (CLI) | today  | 7766               | 10  | 0      | 1075     | 758    | 980    | 980    |
| /api/stats            | 7d     | 44056              | 10  | 0      | 5071     | 3643   | 5330   | 5330   |
| /api/stats/overall    | 7d     | 44056              | 10  | 0      | 3377     | 4204   | 5001   | 5001   |
| /api/stats/daily      | 7d     | 44056              | 10  | 0      | 272      | 211    | 310    | 310    |
| /api/limits/drain     | 7d     | 44056              | 10  | 0      | 149      | 229    | 299    | 299    |
| /api/limits/overview  | 7d     | 44056              | 10  | 0      | 93       | 116    | 203    | 203    |
| turnstash stats (CLI) | 7d     | 44056              | 10  | 0      | 5663     | 3747   | 6065   | 6065   |
| /api/stats            | 30d    | 83947              | 10  | 0      | 1012     | 1188   | 1603   | 1603   |
| /api/stats/overall    | 30d    | 83947              | 10  | 0      | 385      | 443    | 692    | 692    |
| /api/stats/daily      | 30d    | 83947              | 10  | 0      | 357      | 332    | 368    | 368    |
| /api/limits/drain     | 30d    | 83947              | 10  | 0      | 178      | 409    | 460    | 460    |
| /api/limits/overview  | 30d    | 83947              | 10  | 0      | 77       | 68     | 112    | 112    |
| turnstash stats (CLI) | 30d    | 83947              | 10  | 0      | 1735     | 1943   | 3249   | 3249   |
| /api/stats            | all    | 188304             | 10  | 0      | 1649     | 1765   | 2551   | 2551   |
| /api/stats/overall    | all    | 188304             | 10  | 0      | 1259     | 904    | 1341   | 1341   |
| /api/stats/daily      | all    | 188304             | 10  | 0      | 765      | 610    | 752    | 752    |
| /api/limits/drain     | all    | 188304             | 10  | 0      | 979      | 1240   | 2018   | 2018   |
| /api/limits/overview  | all    | 188304             | 10  | 0      | 124      | 73     | 105    | 105    |
| turnstash stats (CLI) | all    | 188304             | 10  | 0      | 2896     | 2871   | 3684   | 3684   |
| /api/limits/current   | none   | n/a                | 10  | 0      | 10       | 8      | 10     | 10     |

CLI startup floor (`turnstash --version`): p50 501 ms.

## Reads while the worker drains incremental B

| endpoint             | window | requests in window | n   | errors | first ms | p50 ms | p95 ms | max ms |
| -------------------- | ------ | ------------------ | --- | ------ | -------- | ------ | ------ | ------ |
| /api/stats           | 30m    | n/a                | 79  | 0      | n/a      | 103    | 151    | 516    |
| /api/stats/overall   | 30m    | n/a                | 79  | 0      | n/a      | 7      | 20     | 130    |
| /api/stats/daily     | 30m    | n/a                | 79  | 0      | n/a      | 7      | 15     | 24     |
| /api/limits/drain    | 30m    | n/a                | 79  | 0      | n/a      | 10     | 20     | 31     |
| /api/limits/overview | 30m    | n/a                | 78  | 0      | n/a      | 53     | 87     | 102    |
| /api/limits/current  | none   | n/a                | 78  | 0      | n/a      | 6      | 20     | 47     |

## Slowest statements (auto_explain pass)

| ms     | endpoint           | window | plan file                      | query                                                                                                                      |
| ------ | ------------------ | ------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 3533.8 | /api/stats/overall | 7d     | explain/stats-overall__7d.txt  | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 3498.4 | /api/stats         | 7d     | explain/stats__7d.txt          | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 2539.9 | /api/stats         | all    | explain/stats__all.txt         | `select count(*) from "messages" where "messages"."conversation_id" in (select "model_requests"."conversation_id" from "m` |
| 1293.4 | /api/stats         | all    | explain/stats__all.txt         | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |
| 1243.2 | /api/stats/overall | all    | explain/stats-overall__all.txt | `select count(*) from "messages" where "messages"."conversation_id" in (select "model_requests"."conversation_id" from "m` |
| 876.7  | /api/stats         | 30d    | explain/stats__30d.txt         | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 758.4  | /api/stats         | 30d    | explain/stats__30d.txt         | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |
| 689.2  | /api/stats/daily   | all    | explain/stats-daily__all.txt   | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |
| 605.9  | /api/stats/overall | 30d    | explain/stats-overall__30d.txt | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 580.1  | /api/stats/overall | 30d    | explain/stats-overall__30d.txt | `select count(*), count(distinct "priced"."conversation_id"), coalesce(sum("priced"."cost_usd"), 0), count(*) filter (whe` |
| 566.6  | /api/stats/overall | all    | explain/stats-overall__all.txt | `select count(*), count(distinct "priced"."conversation_id"), coalesce(sum("priced"."cost_usd"), 0), count(*) filter (whe` |
| 415.6  | /api/stats/daily   | 30d    | explain/stats-daily__30d.txt   | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |
| 372.9  | /api/stats         | 7d     | explain/stats__7d.txt          | `select "provider", count(*), count(distinct "priced"."conversation_id"), coalesce(sum("priced"."cost_usd"), 0), sum("pri` |
| 243.9  | /api/stats/overall | 7d     | explain/stats-overall__7d.txt  | `select count(*), count(distinct "priced"."conversation_id"), coalesce(sum("priced"."cost_usd"), 0), count(*) filter (whe` |
| 233.5  | /api/stats/daily   | 7d     | explain/stats-daily__7d.txt    | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |

## Top statements, first sync, during sync

| total ms | calls | mean ms | rows   | shared read | query                                                                                                                                          |
| -------- | ----- | ------- | ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 67147    | 1493  | 45.0    | 746500 | 34963       | `insert into "source_records" ("id", "stream_ref", "provider", "record_key", "content_hash", "payload", "observed_at", "redactions", "convers` |
| 20601    | 577   | 35.7    | 115400 | 1266        | `insert into "messages" ("id", "conversation_id", "message_key", "seq", "turn_index", "role", "parent_message_key", "created_at", "parts", "t` |
| 18486    | 1493  | 12.4    | 3223   | 0           | `SELECT pg_advisory_xact_lock(lock_key) FROM ( SELECT DISTINCT hashtextextended(value, $501) AS lock_key FROM unnest(ARRAY[$1, $2, $3, $4, $5` |
| 10737    | 946   | 11.3    | 268295 | 65508       | `select "source_streams"."stream_id", "source_streams"."machine_id", "source_records"."record_key", "source_records"."payload", "source_recor` |
| 7021     | 159   | 44.2    | 31800  | 419         | `insert into "tool_executions" ("id", "conversation_id", "message_key", "tool_key", "name", "input", "output", "status", "started_at", "ended` |

## Top statements, first sync, during drain

| total ms | calls | mean ms | rows   | shared read | query                                                                                                                                          |
| -------- | ----- | ------- | ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 21920    | 1019  | 21.5    | 203800 | 3774        | `insert into "messages" ("id", "conversation_id", "message_key", "seq", "turn_index", "role", "parent_message_key", "created_at", "parts", "t` |
| 8129     | 780   | 10.4    | 476321 | 104294      | `select "source_streams"."stream_id", "source_streams"."machine_id", "source_records"."record_key", "source_records"."payload", "source_recor` |
| 7972     | 229   | 34.8    | 45800  | 716         | `insert into "tool_executions" ("id", "conversation_id", "message_key", "tool_key", "name", "input", "output", "status", "started_at", "ended` |
| 6604     | 52    | 127.0   | 100825 | 42984       | `select "id", "conversation_id", "provider", "message_key", "request_key", "model_raw", "model_id", "route", "route_hint", "requested_at", "i` |
| 3126     | 44    | 71.0    | 88000  | 390         | `insert into "valuations" ("id", "request_id", "catalog_version", "price_key", "cost_usd", "unpriced_reason", "breakdown", "computed_at", "ac` |

## Top statements, incremental A, during sync

| total ms | calls | mean ms | rows | shared read | query                                                                                                                                          |
| -------- | ----- | ------- | ---- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 34       | 1     | 33.5    | 246  | 38          | `insert into "source_records" ("id", "stream_ref", "provider", "record_key", "content_hash", "payload", "observed_at", "redactions", "convers` |
| 8        | 1     | 7.5     | 0    | 43          | `select "stream_ref", "record_key", "content_hash", "conversation_key", "observed_at" from "source_records" where (("source_records"."stream_` |
| 5        | 1     | 4.8     | 1    | 0           | `select pg_stat_statements_reset()`                                                                                                            |
| 5        | 1     | 4.8     | 1    | 8           | `insert into "ingest_batches" ("id", "machine_id", "received_at", "accepted", "duplicates", "replaced") values ($1, $2, default, $3, $4, $5) ` |
| 4        | 1     | 4.1     | 5    | 28          | `insert into "source_streams" ("id", "machine_id", "provider", "stream_id", "first_seen_at", "last_seen_at") values (default, $1, $2, $3, def` |

## Top statements, incremental A, during drain

| total ms | calls | mean ms | rows  | shared read | query                                                                                                                                          |
| -------- | ----- | ------- | ----- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 2999     | 5     | 599.8   | 36138 | 10797       | `select "source_streams"."stream_id", "source_streams"."machine_id", "source_records"."record_key", "source_records"."payload", "source_recor` |
| 665      | 118   | 5.6     | 42    | 3498        | `insert into "messages" ("id", "conversation_id", "message_key", "seq", "turn_index", "role", "parent_message_key", "created_at", "parts", "t` |
| 315      | 48    | 6.6     | 0     | 2320        | `insert into "tool_executions" ("id", "conversation_id", "message_key", "tool_key", "name", "input", "output", "status", "started_at", "ended` |
| 167      | 1     | 166.6   | 1     | 998         | `select count(*)::int as count from model_requests r where not exists (select $1 from valuations v where v.request_id = r.id and v.active)`    |
| 131      | 58    | 2.3     | 0     | 1           | `insert into "model_requests" ("id", "conversation_id", "provider", "message_key", "request_key", "model_raw", "model_id", "route", "route_hi` |

## Database size

2967 MB in total.

| table                 | rows   | total MB | heap MB | toast MB | indexes MB |
| --------------------- | ------ | -------- | ------- | -------- | ---------- |
| source_records        | 746437 | 1186     | 688     | 440      | 59         |
| messages              | 442318 | 1123     | 359     | 352      | 412        |
| tool_executions       | 156341 | 436      | 131     | 285      | 20         |
| valuations            | 188304 | 90       | 59      | 0        | 32         |
| model_requests        | 188304 | 85       | 48      | 0        | 37         |
| conversation_turns    | 31963  | 12       | 10      | 0        | 2          |
| limit_samples         | 39736  | 10       | 4       | 0        | 7          |
| spatial_ref_sys       | 8500   | 7        | 7       | 0        | 0          |
| source_streams        | 1738   | 1        | 0       | 0        | 1          |
| conversations         | 1738   | 1        | 0       | 0        | 0          |
| ingest_batches        | 1494   | 0        | 0       | 0        | 0          |
| conversation_machines | 1738   | 0        | 0       | 0        | 0          |
| pricing_catalogs      | 1      | 0        | 0       | 0        | 0          |
| dirty_conversations   | 0      | 0        | 0       | 0        | 0          |
