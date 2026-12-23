# Turnstash benchmark

Measures the agent's sync, the server's ingest and normalize drain, and read latency against a generated archive on the production database image. Nothing here talks to a deployed server.

## Run it

From `apps/turnstash`, on the devbox:

```sh
Q_TIMEOUT=600 q bun bench/run.ts
```

The first run writes 1.6 GB of Claude Code and Codex transcripts to `/tmp/claude-1001/turnstash-bench/home`, and later runs reuse them after cutting the lines earlier runs appended. Each run writes `results/<timestamp>/summary.md` and `results.json` under that directory, next to the agent and server output, the memory trace, `pg_stat_statements` dumps per phase and the analyzed plans in `explain/`.

A 30 MB dataset checks that the runner works in about two minutes:

```sh
bun bench/dataset.ts --root /tmp/claude-1001/turnstash-bench-small --size 30m --giant-size 4m
q bun bench/run.ts --root /tmp/claude-1001/turnstash-bench-small --runs 3
```

| Flag                                                     | Default                            | Meaning                                                                                                                  |
| -------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `--root`                                                 | `/tmp/claude-1001/turnstash-bench` | Dataset, manifest and results                                                                                            |
| `--agent-state`                                          | `/var/tmp/turnstash-bench-agent`   | Agent config and outbox. Disk-backed, because `/tmp` is RAM and SQLite fsyncs are free there                             |
| `--generate`                                             | off                                | Write a new dataset even when a manifest exists                                                                          |
| `--size`, `--giants`, `--giant-size`, `--days`, `--seed` | `1.6g`, `2`, `110m`, `180`, `1`    | Dataset scale, used when generating                                                                                      |
| `--runs`                                                 | `10`                               | Timed requests per read, after one untimed first request                                                                 |
| `--db-memory`                                            | unlimited                          | `docker run --memory` for Postgres, to keep the database out of the host's page cache                                    |
| `--keep`                                                 | off                                | Leave the database container running afterwards                                                                          |
| `--skip-vacuum`                                          | off                                | Read straight after the bulk load, without `VACUUM (ANALYZE)`                                                            |
| `--profile`                                              | off                                | Write a CPU profile of the server to `profiles/`                                                                         |
| `--profile-agent`                                        | off                                | Write a CPU profile of each agent run. Bun's profiler grows by about 40 MB/s of agent work, so use it on a small dataset |

## What a run does

1. Starts `turnstash-bench-db` from the deployment's pinned ParadeDB image with `shared_buffers=64MB` and a 1 GB `/dev/shm`, on port 55491.
2. Starts the server from source on port 4391 with production worker settings and the LiteLLM refresh off.
3. Enrolls the agent from source. The agent gets a fake `HOME` holding only the generated trees, so no real transcripts, Claude state file or T3 Code database reach the run.
4. First sync, then waits until `dirty_conversations` is empty and every request has an active valuation. It checks the archive's record, conversation and request counts against the manifest, records autovacuum state and runs `VACUUM (ANALYZE)`. Production tables have been vacuumed many times, and reading straight after a bulk load measures stale statistics and heap fetches instead.
5. Reads each endpoint and the `turnstash stats` CLI for the windows 30m, today, 7d, 30d and all time. The windows end at the dataset's anchor time, so a 30-minute window holds the generated recent activity even when the data was written hours earlier.
6. Incremental round A appends about 200 lines to the largest Claude conversation and four short ones, syncs and times how long until `/api/stats` shows the new requests. Round B repeats the append and loops the 30-minute reads while the worker drains.
7. Runs every read once more with `auto_explain` logging analyzed plans with buffers, then removes the container.

A profiled run is slower, so use its timings to find hot spots and the unprofiled run as the baseline. Each profile comes with a Markdown summary next to it.

Peak RSS per phase comes from `VmHWM` after resetting it through `/proc/<pid>/clear_refs`, so short spikes between samples still count. Postgres memory is the container's anonymous and shared memory, without page cache.

## Generated data

`dataset.ts` writes transcripts in the shapes of the provider fixtures: Claude Code assistant messages that span several records with one usage block, tool results stored twice as Claude Code does, and Codex rollouts with reasoning, function calls and `token_count` events that carry plan usage. Conversation sizes follow a log-normal tail capped at 60 MB, plus the giants, which end a few minutes before the anchor. Timestamps cover the last 180 days and thin out toward the start, and eight sessions end within the last hour. The same seed writes the same records; only the anchor time changes.

`bun bench/dataset.ts append --root <dir>` appends one round of recent activity by hand.

## Baseline

`baseline/summary.md` is the default-scale run on 2026-12-07, with the product code at `4ea085a1`. Its full results, analyzed plans and CPU profile rankings are attached to the pull request that added this benchmark rather than kept here.

Compare a later run against the baseline by plan shape, buffers, and calls and rows per statement first, because those do not depend on the machine. The baseline ran with `shared_buffers=256MB` and later runs use 64 MB, so more of their buffers count as `shared read` instead of `shared hit`. Timings and RSS moved a lot between three full runs on this shared devbox, with load averages of 8 to 16: `/api/stats` for all time took 2487, 1765 and 1410 ms at p50, and server peak RSS during the first sync was 787, 533 and 575 MB. Treat a timing change as real only when it is well outside that spread.
