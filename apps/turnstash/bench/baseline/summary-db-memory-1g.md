# Turnstash benchmark, 2026-12-07T21:15:15.296Z

Host: 8 CPUs, 25 GB RAM, load 8.94 7.80 8.53 at start. Every number below was measured in this run unless the column says otherwise.

## Dataset

1.71 GB of JSONL, 746602 records, 1738 conversations, 188304 priced requests (Claude 330183 records, Codex 416419). Largest: codex 127 MB, claude 110 MB, claude 26 MB, claude 21 MB, codex 20 MB. Windows end at the dataset anchor 2026-12-07T20:25:52.545Z, 49 minutes before the run started.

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
| first sync                    | 424.7        | 238           | 250.4       | 575                   | 125.3              | drained | 511                    | 210.8        | 365.0          | 233              | n/a                     |
| incremental A                 | 3.8          | 132           | 3.3         | 161                   | 21.6               | drained | 504                    | 6.3          | 6.1            | 115              | 25.0                    |
| incremental B (reads running) | 3.1          | 142           | 3.8         | 314                   | 21.5               | drained | 583                    | 16.6         | 28.2           | 136              | 24.0                    |

## Before the reads

Autovacuum state when the first drain finished:

| table           | live   | dead  | modified since analyze | last analyze                  | last vacuum                   |
| --------------- | ------ | ----- | ---------------------- | ----------------------------- | ----------------------------- |
| conversations   | 1742   | 0     | 149                    | 2026-12-07 21:24:06.328769+00 | 2026-12-07 21:23:06.289587+00 |
| messages        | 432601 | 0     | 77472                  | 2026-12-07 21:24:18.908494+00 | 2026-12-07 21:24:13.232921+00 |
| model_requests  | 188515 | 34067 | 67838                  | 2026-12-07 21:24:09.920727+00 | 2026-12-07 21:24:09.395985+00 |
| source_records  | 744657 | 0     | 0                      | 2026-12-07 21:23:10.186243+00 | 2026-12-07 21:22:17.76473+00  |
| tool_executions | 155898 | 0     | 29228                  | 2026-12-07 21:24:08.589024+00 | 2026-12-07 21:24:07.216493+00 |
| valuations      | 190304 | 0     | 34210                  | 2026-12-07 21:24:19.543269+00 | 2026-12-07 21:24:19.156468+00 |

`VACUUM (ANALYZE)` took 12.182 s before the reads, to match a database autovacuum has kept up with.

## Reads, idle worker

| endpoint              | window | requests in window | n   | errors | first ms | p50 ms | p95 ms | max ms |
| --------------------- | ------ | ------------------ | --- | ------ | -------- | ------ | ------ | ------ |
| /api/stats            | 30m    | 272                | 10  | 0      | 482      | 171    | 272    | 272    |
| /api/stats/overall    | 30m    | 272                | 10  | 0      | 27       | 13     | 61     | 61     |
| /api/stats/daily      | 30m    | 272                | 10  | 0      | 36       | 10     | 22     | 22     |
| /api/limits/drain     | 30m    | 272                | 10  | 0      | 30       | 14     | 44     | 44     |
| /api/limits/overview  | 30m    | 272                | 10  | 0      | 126      | 126    | 291    | 291    |
| turnstash stats (CLI) | 30m    | 272                | 10  | 0      | 1123     | 706    | 1113   | 1113   |
| /api/stats            | today  | 7766               | 10  | 0      | 390      | 358    | 470    | 470    |
| /api/stats/overall    | today  | 7766               | 10  | 0      | 103      | 92     | 142    | 142    |
| /api/stats/daily      | today  | 7766               | 10  | 0      | 110      | 92     | 95     | 95     |
| /api/limits/drain     | today  | 7766               | 10  | 0      | 107      | 77     | 116    | 116    |
| /api/limits/overview  | today  | 7766               | 10  | 0      | 50       | 59     | 102    | 102    |
| turnstash stats (CLI) | today  | 7766               | 10  | 0      | 966      | 1034   | 1244   | 1244   |
| /api/stats            | 7d     | 44056              | 10  | 0      | 4251     | 4023   | 6500   | 6500   |
| /api/stats/overall    | 7d     | 44056              | 10  | 0      | 3663     | 4128   | 5849   | 5849   |
| /api/stats/daily      | 7d     | 44056              | 10  | 0      | 277      | 257    | 289    | 289    |
| /api/limits/drain     | 7d     | 44056              | 10  | 0      | 223      | 229    | 267    | 267    |
| /api/limits/overview  | 7d     | 44056              | 10  | 0      | 84       | 76     | 140    | 140    |
| turnstash stats (CLI) | 7d     | 44056              | 10  | 0      | 4946     | 5133   | 5611   | 5611   |
| /api/stats            | 30d    | 83947              | 10  | 0      | 1034     | 953    | 1314   | 1314   |
| /api/stats/overall    | 30d    | 83947              | 10  | 0      | 660      | 585    | 741    | 741    |
| /api/stats/daily      | 30d    | 83947              | 10  | 0      | 386      | 331    | 357    | 357    |
| /api/limits/drain     | 30d    | 83947              | 10  | 0      | 158      | 394    | 461    | 461    |
| /api/limits/overview  | 30d    | 83947              | 10  | 0      | 106      | 64     | 85     | 85     |
| turnstash stats (CLI) | 30d    | 83947              | 10  | 0      | 1525     | 1415   | 3632   | 3632   |
| /api/stats            | all    | 188304             | 10  | 0      | 1527     | 1410   | 1704   | 1704   |
| /api/stats/overall    | all    | 188304             | 10  | 0      | 622      | 607    | 737    | 737    |
| /api/stats/daily      | all    | 188304             | 10  | 0      | 388      | 322    | 382    | 382    |
| /api/limits/drain     | all    | 188304             | 10  | 0      | 1021     | 1036   | 1157   | 1157   |
| /api/limits/overview  | all    | 188304             | 10  | 0      | 53       | 50     | 91     | 91     |
| turnstash stats (CLI) | all    | 188304             | 10  | 0      | 1741     | 2097   | 5164   | 5164   |
| /api/limits/current   | none   | n/a                | 10  | 0      | 77       | 21     | 39     | 39     |

CLI startup floor (`turnstash --version`): p50 587 ms.

## Reads while the worker drains incremental B

| endpoint             | window | requests in window | n   | errors | first ms | p50 ms | p95 ms | max ms |
| -------------------- | ------ | ------------------ | --- | ------ | -------- | ------ | ------ | ------ |
| /api/stats           | 30m    | n/a                | 77  | 0      | n/a      | 122    | 424    | 877    |
| /api/stats/overall   | 30m    | n/a                | 77  | 0      | n/a      | 8      | 24     | 72     |
| /api/stats/daily     | 30m    | n/a                | 77  | 0      | n/a      | 9      | 28     | 55     |
| /api/limits/drain    | 30m    | n/a                | 77  | 0      | n/a      | 13     | 41     | 68     |
| /api/limits/overview | 30m    | n/a                | 77  | 0      | n/a      | 62     | 136    | 154    |
| /api/limits/current  | none   | n/a                | 76  | 0      | n/a      | 8      | 35     | 127    |

## Slowest statements (auto_explain pass)

| ms     | endpoint           | window | plan file                      | query                                                                                                                      |
| ------ | ------------------ | ------ | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 3850.4 | /api/stats         | 7d     | explain/stats__7d.txt          | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 3849.0 | /api/stats/overall | 7d     | explain/stats-overall__7d.txt  | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 2468.8 | /api/stats         | all    | explain/stats__all.txt         | `select count(*) from "messages" where "messages"."conversation_id" in (select "model_requests"."conversation_id" from "m` |
| 1520.4 | /api/stats/overall | 30d    | explain/stats-overall__30d.txt | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 1511.3 | /api/stats         | 30d    | explain/stats__30d.txt         | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 945.5  | /api/stats/overall | 30d    | explain/stats-overall__30d.txt | `select count(*), count(distinct "priced"."conversation_id"), coalesce(sum("priced"."cost_usd"), 0), count(*) filter (whe` |
| 938.0  | /api/stats/overall | all    | explain/stats-overall__all.txt | `select count(*) from "messages" where "messages"."conversation_id" in (select "model_requests"."conversation_id" from "m` |
| 802.8  | /api/stats         | all    | explain/stats__all.txt         | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |
| 750.8  | /api/stats         | 30d    | explain/stats__30d.txt         | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |
| 579.8  | /api/stats/overall | all    | explain/stats-overall__all.txt | `select count(*), count(distinct "priced"."conversation_id"), coalesce(sum("priced"."cost_usd"), 0), count(*) filter (whe` |
| 437.0  | /api/stats/daily   | all    | explain/stats-daily__all.txt   | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |
| 431.2  | /api/stats/daily   | 30d    | explain/stats-daily__30d.txt   | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |
| 421.9  | /api/stats         | today  | explain/stats__today.txt       | `select count(*) from "messages" where (("messages"."conversation_id" in (select "model_requests"."conversation_id" from ` |
| 366.8  | /api/stats         | 7d     | explain/stats__7d.txt          | `select "project_key", max("priced"."project_path"), count(*), count(distinct "priced"."conversation_id"), coalesce(sum("` |
| 252.4  | /api/stats/daily   | 7d     | explain/stats-daily__7d.txt    | `select to_char("priced"."requested_at" at time zone $1, 'YYYY-MM-DD') as "date", count(*), count(distinct "priced"."conv` |

## Top statements, first sync, during sync

| total ms | calls | mean ms | rows   | shared read | query                                                                                                                                          |
| -------- | ----- | ------- | ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 70358    | 1493  | 47.1    | 746500 | 35521       | `insert into "source_records" ("id", "stream_ref", "provider", "record_key", "content_hash", "payload", "observed_at", "redactions", "convers` |
| 21305    | 676   | 31.5    | 135200 | 1457        | `insert into "messages" ("id", "conversation_id", "message_key", "seq", "turn_index", "role", "parent_message_key", "created_at", "parts", "t` |
| 17232    | 1146  | 15.0    | 324935 | 83287       | `select "source_streams"."stream_id", "source_streams"."machine_id", "source_records"."record_key", "source_records"."payload", "source_recor` |
| 11575    | 1493  | 7.8     | 3223   | 0           | `SELECT pg_advisory_xact_lock(lock_key) FROM ( SELECT DISTINCT hashtextextended(value, $501) AS lock_key FROM unnest(ARRAY[$1, $2, $3, $4, $5` |
| 7244     | 181   | 40.0    | 36200  | 389         | `insert into "tool_executions" ("id", "conversation_id", "message_key", "tool_key", "name", "input", "output", "status", "started_at", "ended` |

## Top statements, first sync, during drain

| total ms | calls | mean ms | rows   | shared read | query                                                                                                                                          |
| -------- | ----- | ------- | ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 17424    | 902   | 19.3    | 180400 | 3452        | `insert into "messages" ("id", "conversation_id", "message_key", "seq", "turn_index", "role", "parent_message_key", "created_at", "parts", "t` |
| 12040    | 592   | 20.3    | 421667 | 88497       | `select "source_streams"."stream_id", "source_streams"."machine_id", "source_records"."record_key", "source_records"."payload", "source_recor` |
| 7715     | 43    | 179.4   | 83287  | 63351       | `select "id", "conversation_id", "provider", "message_key", "request_key", "model_raw", "model_id", "route", "route_hint", "requested_at", "i` |
| 6091     | 197   | 30.9    | 39400  | 616         | `insert into "tool_executions" ("id", "conversation_id", "message_key", "tool_key", "name", "input", "output", "status", "started_at", "ended` |
| 2298     | 39    | 58.9    | 78000  | 623         | `insert into "valuations" ("id", "request_id", "catalog_version", "price_key", "cost_usd", "unpriced_reason", "breakdown", "computed_at", "ac` |

## Top statements, incremental A, during sync

| total ms | calls | mean ms | rows | shared read | query                                                                                                                                          |
| -------- | ----- | ------- | ---- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 27       | 1     | 26.5    | 246  | 38          | `insert into "source_records" ("id", "stream_ref", "provider", "record_key", "content_hash", "payload", "observed_at", "redactions", "convers` |
| 11       | 1     | 11.0    | 0    | 45          | `select "stream_ref", "record_key", "content_hash", "conversation_key", "observed_at" from "source_records" where (("source_records"."stream_` |
| 6        | 1     | 6.3     | 5    | 19          | `insert into "source_streams" ("id", "machine_id", "provider", "stream_id", "first_seen_at", "last_seen_at") values (default, $1, $2, $3, def` |
| 4        | 7     | 0.6     | 0    | 0           | `select "provider", count(*), count(distinct "priced"."conversation_id"), coalesce(sum("priced"."cost_usd"), 0), sum("priced"."input_tokens")` |
| 3        | 1     | 3.2     | 1    | 8           | `insert into "ingest_batches" ("id", "machine_id", "received_at", "accepted", "duplicates", "replaced") values ($1, $2, default, $3, $4, $5) ` |

## Top statements, incremental A, during drain

| total ms | calls | mean ms | rows  | shared read | query                                                                                                                                          |
| -------- | ----- | ------- | ----- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 1360     | 5     | 271.9   | 36138 | 10772       | `select "source_streams"."stream_id", "source_streams"."machine_id", "source_records"."record_key", "source_records"."payload", "source_recor` |
| 1056     | 118   | 8.9     | 42    | 3505        | `insert into "messages" ("id", "conversation_id", "message_key", "seq", "turn_index", "role", "parent_message_key", "created_at", "parts", "t` |
| 640      | 5     | 128.1   | 0     | 2944        | `delete from "messages" where (("messages"."conversation_id" = $1) and ("messages"."message_key" NOT IN (SELECT jsonb_array_elements_text($2:` |
| 459      | 1     | 458.9   | 1     | 971         | `select count(*)::int as count from model_requests r where not exists (select $1 from valuations v where v.request_id = r.id and v.active)`    |
| 409      | 48    | 8.5     | 0     | 2316        | `insert into "tool_executions" ("id", "conversation_id", "message_key", "tool_key", "name", "input", "output", "status", "started_at", "ended` |

## Database size

2966 MB in total.

| table                 | rows   | total MB | heap MB | toast MB | indexes MB |
| --------------------- | ------ | -------- | ------- | -------- | ---------- |
| source_records        | 746055 | 1186     | 688     | 440      | 59         |
| messages              | 442649 | 1123     | 359     | 352      | 412        |
| tool_executions       | 156341 | 436      | 131     | 285      | 20         |
| valuations            | 188304 | 90       | 59      | 0        | 32         |
| model_requests        | 188304 | 84       | 47      | 0        | 37         |
| conversation_turns    | 31963  | 12       | 10      | 0        | 2          |
| limit_samples         | 39736  | 10       | 4       | 0        | 7          |
| spatial_ref_sys       | 8500   | 7        | 7       | 0        | 0          |
| source_streams        | 1738   | 1        | 1       | 0        | 1          |
| conversations         | 1738   | 1        | 0       | 0        | 0          |
| conversation_machines | 1738   | 0        | 0       | 0        | 0          |
| ingest_batches        | 1494   | 0        | 0       | 0        | 0          |
| pricing_catalogs      | 1      | 0        | 0       | 0        | 0          |
| dirty_conversations   | 0      | 0        | 0       | 0        | 0          |
