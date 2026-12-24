# Turnstash benchmark

Shows whether syncing, normalizing or a page got slower or larger, and which SQL statement is responsible. It runs the agent and the server from source against the deployment's database image. Nothing here talks to a deployed server or reads your own transcripts.

## Run it

From `apps/turnstash`, on a Linux machine with Docker:

```sh
Q_POOL=docker Q_TIMEOUT=600 q bun bench/run.ts
```

The default takes about a minute and prints the path of its `summary.md`. The server's log is next to it.

| Flag          | Default                                     | Meaning                                                           |
| ------------- | ------------------------------------------- | ----------------------------------------------------------------- |
| `--size`      | `30m`                                       | Transcripts to generate, in `m` or `g`                            |
| `--runs`      | `5`                                         | Timed requests per page, after one that is reported on its own    |
| `--root`      | `turnstash-bench` in the system temp folder | Where each run gets its own folder                                |
| `--db-memory` | unlimited                                   | Memory limit of the database container, for example `1500m`       |
| `--keep`      | off                                         | Keep the database and the transcripts, to look at a query by hand |

If the temp folder is in memory, set `--root` to a folder on disk. SQLite and the transcripts are otherwise faster than on a real machine.

## What a run does

1. Replays one turn of the Claude Code and Codex [test fixtures](../packages/providers/test/fixtures) with new ids, times and texts until it has written `--size`. Two sessions hold a quarter of the data. The same size gives the same sessions, and only the times follow the clock.
2. Starts the database container `turnstash-bench-db` with the image, command and shared memory of `deploy/docker-compose.yml`, and the server with its production worker settings, both on free ports.
3. Runs `turnstash sync` and waits until every conversation is normalized and every request has a price. It stops with an error when the database holds other numbers of records, conversations or requests than it wrote.
4. Runs `VACUUM (ANALYZE)`, because production tables have been vacuumed many times. Then it records sizes on disk, requests every page and records the memory in use.
5. Adds a few turns to the largest session and four small ones, and syncs again.
6. Deletes the container and the transcripts, and keeps the summary.

## Reading the summary

Run it on both commits with the same flags and compare the two summaries. Look at buffers, calls, rows and sizes first, because they hardly depend on how busy the machine is. The exception is `/limits/drain`: Postgres picks a different plan for it from run to run, and its buffers jump with the plan. Timings vary a lot on a busy machine, so treat a change as real only when it repeats, and prefer processor seconds to elapsed seconds. Every drain includes the 10 seconds the server waits after the last record.

Some problems need more data. The worker prices 2,000 requests at a time, so use at least `--size 100m` to see how it handles a conversation larger than that.

The run does not seal old records, because the server does that only days after they arrive. It also does not measure reads while the worker is busy.
