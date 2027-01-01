<picture>
  <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="assets/banner-compact-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/banner-compact-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/banner-dark.svg">
  <img src="assets/banner-light.svg" alt="aqt-turnstash. every turn counts. search your coding sessions and see what each one cost." width="100%">
</picture>

Find a past coding session by searching message text, commands or file paths. Open the conversation to inspect tool calls and see how much each model request cost.

A local agent reads transcripts from Claude Code, Codex, OpenCode, Cursor, GitHub Copilot, Gemini CLI, Pi and Antigravity. It redacts known secret formats before sending the records to your server.

The server keeps the redacted records, normalizes them into conversations, messages, tool executions and model requests, and indexes the text for search. It prices each request against a versioned LiteLLM catalog and serves the web dashboard.

## Layout

| Path                 | What it is                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| `packages/core`      | Provider ids, per-OS host paths, wire protocol schemas, normalized conversation model, redaction |
| `packages/api`       | Effect `HttpApi` definition and every request and response schema                                |
| `packages/providers` | Per-provider source discovery (agent side) and normalizers (server side), fixture tested         |
| `packages/analysis`  | Turn classification and shell-command analysis behind the insights views                         |
| `packages/pricing`   | Catalog parsing, LiteLLM refresh, model resolution, cost calculation                             |
| `apps/agent`         | The `turnstash` CLI that runs on each machine                                                    |
| `apps/server`        | Effect HttpApi server, Drizzle schema and migrations, normalize and valuation worker             |
| `apps/web`           | Vite and React dashboard on `@aqt/ui`, served by the server                                      |
| `deploy`             | Dockerfile and docker-compose files                                                              |

## Server

The server needs Postgres 17 with the `pg_search` extension for BM25 search. The `paradedb/paradedb` image ships it, and migrations fail without it. Search matches message text and the string values of each message's tool call inputs, such as shell commands and file paths. Output of failed tool calls, and output that shows an error although its command succeeded, such as `build | tail`, has an index of its own. A match in it is listed on the message that made the call, with the role `tool`. Output whose execution names no message stays in the message text. Other output, system prompts and the transcripts that Codex's approval reviews paste are archived but not searched: they took most of the index and pushed the right session down. Both indexes split identifiers into their words, so `normalize` finds `normalizeConversation` and `records` finds `source_records`, while the whole identifier still matches only where its words are adjacent.

Follow the [VPS deployment runbook](deploy/README.md) to pull a GitHub-built image, configure HTTPS and authentik, and back up or restore the database. A source-build option is also available.

The deployment Compose file publishes the server on `127.0.0.1:4320`. Put a TLS reverse proxy in front of it. Configuration is read from the environment:

| Variable                                                              | Meaning                                                                                                                                              |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                        | Postgres connection string                                                                                                                           |
| `ADMIN_TOKEN`                                                         | Required when OIDC is disabled. Ignored when `OIDC_ISSUER` is set.                                                                                   |
| `FILES_DIR`                                                           | Folder for images and documents, required. Put it on a volume and back it up with the database.                                                      |
| `AGENT_IMAGES`                                                        | Images that only an agent looked at: `none` (default), `sample` keeps about one in ten, `all`. Images you put in are always kept.                    |
| `IMAGE_SIZE`                                                          | `full` (default) keeps images as they were sent. `small` keeps new ones as WebP, at most 1568 pixels on the long side.                               |
| `OIDC_ISSUER`                                                         | HTTPS OpenID issuer URL. Enables dashboard SSO.                                                                                                      |
| `OIDC_CLIENT_ID`                                                      | Confidential client ID, required with OIDC                                                                                                           |
| `OIDC_CLIENT_SECRET`                                                  | Client secret, required with OIDC                                                                                                                    |
| `OIDC_ADMIN_SUBJECT`                                                  | The one account allowed dashboard administration, matched against its ID token `sub`                                                                 |
| `APP_ORIGIN`                                                          | Public HTTPS origin without a trailing slash, required with OIDC                                                                                     |
| `PORT`                                                                | Listen port, default 4320                                                                                                                            |
| `WEB_DIST`                                                            | Directory with the built web UI, unset disables static serving                                                                                       |
| `WORKER_INTERVAL_MS`                                                  | Delay between normalize and valuation passes, default 2000                                                                                           |
| `NORMALIZE_SETTLE_MS`                                                 | Quiet time after a conversation's last ingested records before it is normalized, default 10000                                                       |
| `DB_STATEMENT_TIMEOUT_MS`                                             | Maximum duration of each database statement, default 30000. Must be positive. Applies to API requests and worker queries; migrations run without it. |
| `SEAL_AFTER_DAYS`                                                     | Days without new records before a conversation's raw records are sealed into compressed segments, default 7. `0` disables sealing.                   |
| `CLEAN_AFTER_DAYS`                                                    | Days after which old tool output is removed from a session on the server, see below. Default 0, which keeps everything.                              |
| `PRICING_REFRESH_HOURS`                                               | Hours between scheduled LiteLLM pricing refreshes, default 24. The first runs at startup. `0` disables them.                                         |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                                         | OTLP/HTTP collector URL, such as `http://otel-collector:4318`. Unset disables telemetry export.                                                      |
| `OTEL_TRACES_EXPORTER`, `OTEL_LOGS_EXPORTER`, `OTEL_METRICS_EXPORTER` | Set each to `otlp` to export that signal. Standard `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_RESOURCE_ATTRIBUTES` also apply.                           |

Database statement timeouts return HTTP 503 for API requests, except on `POST /api/query`, where a timeout means the submitted query was too expensive and returns 400 with Postgres's message. API and worker database failure logs include the error category, the failed operation (connect, query or commit) and SQLSTATE, without SQL text, parameter values, or raw error messages.

With the OTLP variables set, the server exports traces, logs, and metrics as `turnstash-server`. Each HTTP request is traced; worker passes are traced only when they normalize or price something. SQL spans carry the query text with placeholders, never parameter values, and `authorization` and `cookie` headers are redacted. The OIDC callback is not traced because its URL holds the authorization code. Operational metrics are named `turnstash.*`: ingested records by machine, provider and outcome, batches, normalization failures, worker pass duration and items, queue depth, unpriced requests, archive rows, time since each machine last synced, and today's and month-to-date cost by provider. Queue depth and sync age are sampled every minute. Unpriced requests, archive rows and cost read the whole archive or the current month, so they are sampled every 15 minutes.

Migrations run on startup. The bundled pricing catalog is inserted on first start; `Settings > Pricing` in the UI refreshes it from LiteLLM. The scheduled refresh does the same, but only when the new catalog changes the price of a model that already appears in the archive and no other catalog is still being applied. A new catalog takes over once every request is valued under it: requests whose model it prices exactly like the live catalog keep their valuation, the rest are repriced. A change to the pricing code bumps `pricingVersion` in `packages/pricing`: the worker then reprices every valuation written by an older version, and a new catalog never keeps one. Only the live catalog and one still being applied keep their valuations; a superseded catalog's are deleted when its successor takes over and on startup.

The dashboard and CLI read usage and message counts in 15-minute intervals. The first startup after upgrading builds these summaries from existing requests, prices and messages. The server updates them in the same transaction as the conversation or price change. For a range such as 09:07 to 10:03, it reads the original rows before 09:15 and after 10:00 and uses the summaries in between. Opening or searching a conversation still reads the transcript.

After a parser or model-alias correction, stop the server and run `bun run --cwd apps/server reprocess` with the server's database and authentication environment; on the Compose deployment, follow [Reprocess the archive](deploy/README.md#reprocess-the-archive). Restart the server to let its worker rebuild conversations from retained raw records and recalculate the active catalog's costs. This includes records that previously produced no conversation and excludes deleted conversations. Totals are incomplete until the worker finishes.

The collector trims repeated data before queueing each changed record. Codex keeps the event kind when a response item already holds the message and drops encrypted reasoning. Claude Code drops text from `toolUseResult` when its `tool_result` block repeats it in full. OpenCode and Cursor store JSON columns as parsed values. The collector hashes the redacted source before trimming, so rescanning an unchanged record preserves its identity.

**The images you put into a session are sent in full and stored as files.** A record travels without its image bytes and names each image by the SHA-256 of the original. After the records, `sync` asks the server which of these images it wants and lacks, and uploads only those, so an image that another session or machine sent already is never sent twice. The server keeps them, and other inline files such as PDFs, once each in `FILES_DIR`; Postgres holds only their digest, type, size and links. Deleting the last conversation that names a file deletes the file. An upload that fails is repeated by the next `sync`, and records do not wait for it. `turnstash status` says `all sent, as of 31 Dec 2026, 19:08` only when it has read every session of the enabled providers since the upgrade and the server has each image that it keeps. Otherwise it says how many images wait or cannot be sent, that sessions have not been checked yet, or that some could not be read. Only delete a local session that has not changed since the time it shows. Turnstash never deletes one. Image data inside text that a command printed, such as a data URI in a source file, is not kept.

**Images that only an agent looked at are not uploaded**: files it opened, screenshots, rendered pages, video frames. They are most of the images in a session and rarely looked at again. The transcript keeps a note in their place, `[image, not stored]`, next to the call that opened them, which names the path if the agent gave one. While the local session exists, the image is still in it. `AGENT_IMAGES=sample` keeps about one in ten, and `AGENT_IMAGES=all` keeps every one, which you want before you delete local sessions whose screenshots matter to you. The setting applies to what is synced from then on. What is stored already stays until you run [`delete-agent-images`](deploy/README.md#delete-stored-images-of-agents). The server can tell for Claude Code and Codex who put an image in. For other tools it keeps every image. A PDF too large for a record, above about 6 MB, follows the same rule. A file that you attached in T3 Code and that the agent opened by its path counts as yours.

With `IMAGE_SIZE=small` the server compresses each PNG and JPEG once, when it arrives. The digest stays that of the original, so nothing is uploaded again. Images that are already stored change only when you run [`shrink-images`](deploy/README.md#make-stored-images-smaller), and their full versions are gone afterwards.

Turnstash 0.11 to 0.13 did not send images. The first `sync` of a newer agent reads every local session once more, without sending its records again, and uploads the images that are missing. An image whose session is no longer on the machine cannot come back.

A Claude Code attachment over 2 KB, such as a prompt snapshot or skill listing, is named in the transcript without its body, which the raw record keeps.

**Upgrade the server before the CLI.** When a message part matches the entire search text, the server reuses that text. For longer passages within the search text, it stores the start and length of each passage. Short passages, unmatched text and passages behind a larger stretch of other text, such as tool output, keep their own copy. Shared tool inputs and outputs stay on the tool execution. The server reconstructs the parts for transcript reads, bookmarks, search context and Markdown exports. Existing rows remain readable and get the smaller format on normalization. Older servers cannot read the smaller format. Back up the database before upgrading if you need to roll back. [Reprocessing](deploy/README.md#reprocess-the-archive) also applies the storage changes to older conversations and removes OpenCode file store records whose row the same machine's OpenCode database sent.

Raw records of a conversation that received nothing for `SEAL_AFTER_DAYS` are sealed: an hourly job packs them into zstd-compressed rows of `record_segments`, which takes about a sixth of the space, and sets `source_records.payload` to NULL. The `source_records` row stays, so a resent record is still recognised, and a record replaced later is stored inline again. Normalizing and reprocessing read both forms. SQL over `source_records.payload` therefore only sees conversations that are still receiving records. Reprocessing keeps an OpenCode file store record whose database row is already sealed. Sealing an existing archive frees the space inside `source_records`; `VACUUM FULL` returns it to the disk. An older server image cannot read sealed records, so set `SEAL_AFTER_DAYS=0` on the first start of this version if you may need to roll back.

### Clean old sessions

The server can cut what an agent no longer needs out of old sessions. This is off by default and only changes what the server stores, never a file on the machine that sent it. `CLEAN_AFTER_DAYS=14` turns it on for sessions that ended, and last received a record, at least 14 days ago. An hourly job then removes:

- **Files and search results** that `Read`, `Grep`, `cat`, `rg`, `git diff` and the like returned, over 512 characters.
- **Long output of other commands that worked**, over 4,096 characters. The first 256 and the last 2,048 stay. The same goes for what MCP tools returned inside a Codex script, which TurnStash stores but never shows.
- **Internal provider records** that TurnStash never shows: Claude Code's API request logs and thinking signatures, and Codex's compaction records, which mostly repeat other records.

A note with the size and the date takes the place of each cut. The session still lists, opens and prices as before: prompts, replies, reasoning, tool calls and their input, edits, failed calls, and output that names an error or an image stay whole, so search finds the same sessions. Other results of MCP servers, web tools and subagents stay too. Sessions of Gemini, Antigravity and VS Code Copilot, and those in OpenCode's old file storage, are not cut. The server parses each session before and after, and keeps it whole when anything but that output would differ.

Cleaning works with sealing: a sealed session is packed again without what was cut, and one that is not sealed yet is sealed later as usual. Reprocessing keeps the cuts, and so does syncing the session again, because the server still knows each record by its original hash. New messages in a cleaned session are kept in full until it is idle again. If the source rewrites a record, the new version is stored whole and cut later.

There is no way back, and once you delete a session locally the server has the only copy. [See what would go](deploy/README.md#clean-old-sessions) before you turn it on.

## Plan limits

The Limits page shows how much of each subscription window is left, when it resets, and where the usage went. Codex reports its limits in every transcript, so history comes from the archive. Claude Code keeps its current usage in `cachedUsageUtilization` in `~/.claude.json`; `turnstash sync` sends only the percentages, reset times, plan tier and a hash of the account ids from it, and never reads an OAuth token. The server therefore holds no provider credentials. When readings name several accounts of a provider, the page shows each on its own. A Codex reading belongs to the account that created the session, because the transcript names no other. Neither requests nor plan prices name an account, so the cost and expired value of a window are unknown while a provider has several.

Upgrading bumps the Codex and Claude parser versions, so the worker re-normalizes those conversations at startup to fill in limit history.

### Quota alerts

In Settings, under Display, opt in to warnings when quota is at or below 10%, is projected to run out within an hour before reset, or may reset within an hour with at least 20% unused. Both alert types default off. Forecasts use the last hour's pace and require more than 15 minutes of observations; readings older than 30 minutes do not trigger alerts.

Alerts appear throughout the dashboard. Desktop notifications are a separate opt-in and require browser permission. Turnstash must remain open, and background tabs may be delayed by the browser. Preferences and dismissals are saved in this browser. Each alert type sends at most one desktop notification per quota window across tabs when storage is available. For alerts with the dashboard closed, use the server quota metrics and [OpenObserve setup guide](deploy/openobserve.md). OpenObserve owns its alert rules, destinations and cooldowns independently of these browser preferences.

## Agent

Install [GitHub CLI](https://cli.github.com/) on each machine that collects transcripts. Run the agent as the same OS user who runs your coding tools. Authenticate with an account that can access the repository, then download the newest executable, check it and install it. On macOS and Linux:

```sh
gh auth login
tag=$(gh release list --repo Aquitano/aqt --json tagName --jq '[.[].tagName | select(startswith("turnstash/v"))][0]')
file=turnstash-$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
cd "$(mktemp -d)"
gh release download "$tag" --repo Aquitano/aqt --pattern "$file" --pattern SHA256SUMS
grep " $file\$" SHA256SUMS | shasum -a 256 -c - &&
  mkdir -p "$HOME/.local/bin" &&
  install -m 755 "$file" "$HOME/.local/bin/turnstash"
"$HOME/.local/bin/turnstash" --help
```

On Windows, in PowerShell 7:

```powershell
gh auth login
$tag = gh release list --repo Aquitano/aqt --json tagName --jq '[.[].tagName | select(startswith("turnstash/v"))][0]'
$cpu = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
$file = "turnstash-windows-$cpu.exe"
Set-Location (New-Item -ItemType Directory "$env:TEMP\turnstash-$(New-Guid)")
gh release download $tag --repo Aquitano/aqt --pattern $file --pattern SHA256SUMS
$hash = (Get-FileHash $file).Hash.ToLower()
if (!(Select-String -Quiet -SimpleMatch "$hash  $file" SHA256SUMS)) { throw "$file does not match SHA256SUMS" }
New-Item -ItemType Directory -Force "$HOME\.local\bin" | Out-Null
Copy-Item $file "$HOME\.local\bin\turnstash.exe"
& "$HOME\.local\bin\turnstash.exe" --help
```

Keep `~/.local/bin` on your `PATH`. To upgrade, run the same commands again; the schedule keeps using the installed path. **Coming from 0.13.0 or older, also run `~/.local/bin/turnstash schedule install` right after installing**, with your own `--every` if it is not 15 minutes. The old schedule starts the agent with Bun, which cannot run the executable, so nothing would sync. Windows cannot replace a program that runs, so when the copy fails, rename the old `turnstash.exe` first. If you installed that release with Bun, run `bun remove -g @aqt/turnstash` after that, or your shell may keep starting it.

Each release also has `turnstash.js` for [Bun](https://bun.sh/docs/installation) 1.4.2 or newer. Installed as `turnstash` on macOS or Linux, its first line passes Bun the right options. Anywhere else, start it with `bun --no-env-file --config=/dev/null <path>/turnstash.js`, on Windows with `--config=NUL`. Without these options Bun loads the `.env` and `bunfig.toml` of the current folder, so a repository could redirect a sync or run its own code. After replacing the script with the executable, run `turnstash schedule install` again.

To run an unreleased change, build from a checkout instead: `gh repo clone Aquitano/aqt`, then in `aqt/apps/turnstash` run `bun install --frozen-lockfile` and `bun run --cwd apps/agent build`, and install `apps/agent/dist/turnstash.js` as `turnstash`.

With authentik enabled, sign in to the dashboard and open **Settings > Machines > Enrol machine**. Choose the machine name, operating system, and architecture. On that machine, run `turnstash connect` and paste the generated command when it asks, which keeps the token out of the shell history and the process list. Then run `turnstash sync` and `turnstash status`. The UI shows the machine token once. Each machine has its own token and does not need an authentik browser session to sync.

When the server uses token authentication, you can also enroll directly with its admin token:

```sh
printf 'Admin token: '
read -r -s turnstash_admin_token
printf '\n'
turnstash enroll --server https://turnstash.example.com --admin-token "$turnstash_admin_token" --name laptop
unset turnstash_admin_token
turnstash sync
turnstash status
```

Replace the example URL with your server's HTTPS URL and choose a different name for each machine. Open the dashboard and confirm that the first sync's conversations appear. Then install automatic sync:

```sh
turnstash schedule install --every 15m
```

After an install or upgrade, open a new shell, because an open one can keep starting the old copy. The schedule needs systemd on Linux. In WSL, set `systemd=true` under `[boot]` in `/etc/wsl.conf` and restart WSL, or let a Windows scheduled task run `wsl -e ~/.local/bin/turnstash sync`. Install the schedule in a login of the user it is for: after `su` or `sudo -u`, set `XDG_RUNTIME_DIR=/run/user/$(id -u)` first. On a Linux machine that must sync after logout, enable its user services with `sudo loginctl enable-linger "$USER"`. Keep the installed agent at its current path, or reinstall the schedule after moving it.

If you create a machine in Settings, use `turnstash connect` instead of `enroll`. This saves that machine's credentials without creating another machine. A script can pass `--server`, `--machine-id` and `--token` itself.

An existing agent connection cannot be replaced with a different machine or server because its sync checkpoints and queued batches belong to that connection. To use a second server, set both `TURNSTASH_CONFIG_DIR` and `TURNSTASH_STATE_DIR` to separate directories before enrolling. `connect` can refresh the token for the same server and machine.

To distribute the agent as a package, run `bun pm --cwd apps/agent pack`. Packing builds the bundle automatically. After a version has been published to the configured registry, install it with `bun add -g --registry https://npm.aquitano.me @aqt/turnstash`. The turnstash workflow does not publish the agent package.

`enroll` writes `~/.config/aqt-turnstash/config.json` (mode 0600) with the machine token. `sync` scans every provider root, extracts new records, redacts them, queues them in `~/.local/state/aqt-turnstash/agent.db` (on Windows both are under `%APPDATA%` and `%LOCALAPPDATA%`) and pushes batches of at most 500 records or 8 MB with idempotent batch ids. `schedule install` writes a launchd agent, a systemd user timer or a Task Scheduler job. `doctor` lists the discovered roots and checks the server, `status` shows the outbox.

By default, `sync` finishes scanning before it uploads. To reduce peak disk use on a large first sync, run `turnstash sync --push-during-scan`. After each SQLite commit, the agent uploads the queue if it has added at least 1,000 records or 8 MiB of payloads since the last upload. This can send more partial batches. A single commit or an existing backlog can exceed either threshold.

Only one `sync` runs at a time. One that starts while another with the same state folder is running says so and exits with 0. `sync --dry-run` is not held back. If an upload fails, the agent finishes scanning, saves the remaining records and reports the error. Run `turnstash sync` again to resume. Both modes fetch deletion markers once after all batches succeed. The server ignores records for deleted conversations even if the agent has yet to learn about the deletion.

Environment overrides: `TURNSTASH_CONFIG_DIR`, `TURNSTASH_STATE_DIR`, plus the provider specific ones (`CLAUDE_CONFIG_DIR`, `CLAUDE_CONFIG_DIRS`, `TURNSTASH_DESKTOP_SESSIONS_DIR`, `CODEX_HOME`, `OPENCODE_DATA_DIR`, `OPENCODE_DB_PREFIX`, `TURNSTASH_CURSOR_DB`, `TURNSTASH_COPILOT_SESSION_STATE_DIR`, `TURNSTASH_COPILOT_SESSION_STORE_DB`, `TURNSTASH_COPILOT_GLOBAL_STORAGE_DIR`, `TURNSTASH_COPILOT_WORKSPACE_STORAGE_DIR`, `GEMINI_SESSIONS_DIR`, `GEMINI_DIR`, `PI_SESSIONS_DIR`, `OMP_SESSIONS_DIR`, `ANTIGRAVITY_DATA_DIR`, `TURNSTASH_T3_STATE_DB`).

Copilot collection includes retained CLI journals in `~/.copilot/session-state`, both `<session-id>.jsonl` and `<session-id>/events.jsonl`, and saved VS Code chats in `User/workspaceStorage/*/chatSessions`. Code, Code - Insiders, and VSCodium are scanned in the OS application-data directory. Set `TURNSTASH_COPILOT_WORKSPACE_STORAGE_DIR` to scan a custom workspace-storage directory. Both JSON snapshots and JSONL update journals are supported without starting VS Code.

Saved VS Code chats retain user messages, assistant text, thinking, tool invocation summaries, model identifiers, and workspace URIs. Editor snapshots and rendered prompt context are omitted. Empty sessions and chats from other extensions produce no conversations. Saved VS Code chats do not supply token counts, so they produce no billable model requests.

`sync` also reads T3 Code's state database, `~/.t3/userdata/statev2.sqlite` unless `TURNSTASH_T3_STATE_DB` names another, read-only. It sends each thread's title, project, creator (you, a delegating agent, or a subagent), parent thread, model, reasoning effort, fast mode, branch, worktree and linked pull requests. For each run it sends the status, the time requested, started and completed, the number of attempts, and the Claude Code session or Codex rollout the run wrote. The server stores them in `t3_threads` and `t3_runs`, and the `t3_runs` view links each run to its archived session. Each sync sends the threads and runs that changed since ten minutes before the previous sync started, which covers rows T3 was still writing, and every run that has not finished yet, so a run is sent again until it completes. A failure here, such as a T3 release that changes its tables, is reported without failing the sync.

`schedule install` needs a connected machine. It saves the current config, state, and provider path overrides and `PATH` in the private file `config.json.schedule.json` beside the agent config. Reinstall the schedule after changing those overrides or moving the installed agent. `turnstash schedule status` exits with 1 when the schedule is off or starts another installation, and with `--every 15m` also when it has another interval. On Linux, the systemd user timer runs while your user manager is active. Enable lingering for your user if it must run after logout.

### Read the archive

In the dashboard, press **Ctrl K** or **Cmd K** to jump to a recent conversation. Type part of a title, project, branch, session ID or linked T3 thread. Use the arrow keys to pick a conversation, or press Enter on the first action to search messages across all time.

**Search** includes tool inputs and errors in tool output. Sort by relevance, newest or oldest and select **One per conversation** to scan distinct threads. Select a match or use the up and down arrow keys in the list to preview nearby messages. Open the transcript at that message or copy the CLI command for an agent. The search URL keeps your selected match. **Search here** narrows the results to the selected conversation.

The read commands query the server's archive from any terminal, across every machine. They need an API token with the read scope from **Settings > Tokens**; the machine token that `sync` uses cannot read. Set it as `TURNSTASH_READ_TOKEN`, or save it in the file `read-token` beside `config.json`, readable only by you. The saved token only goes to the server this machine is connected to. Another server needs its own token in `TURNSTASH_READ_TOKEN` or `--token`. They never open the agent's state database or write its config, so they also work where the collector cannot, such as a sandbox with a read-only home directory.

```sh
printf 'Read token: '
read -r -s TURNSTASH_READ_TOKEN
printf '\n'
export TURNSTASH_READ_TOKEN
turnstash sessions list --query "invoice" --limit 10
turnstash find "relation source_records does not exist"
turnstash find "why did the sync stop" --project turnstash --since 2026-10-01
turnstash read <id> --position 42
turnstash image 3f2a9c0d1b7e4455
turnstash sessions show <id>
turnstash sessions export <id> --tools > session.md
turnstash insights --from 2026-09-01 --project <key>
turnstash stats --from 2026-09-01
turnstash analysis --provider codex
turnstash sql "select model_id, sum(cost_usd) from requests group by 1 order by 2 desc nulls last"
```

The server URL comes from `--server`, then `TURNSTASH_SERVER`, then the enrolled config, and `--token` overrides `TURNSTASH_READ_TOKEN`, which overrides the file. `sessions list`, `stats`, `analysis` and `insights` filter by `--provider`, `--machine` (name or id), `--project`, `--from` and `--to`. The date flags take a UTC date or a UTC timestamp such as `2026-10-01T08:00:00Z`, and a date-only `--to` includes that day. The daily totals in `stats` follow this machine's time zone, as the web UI follows the browser's. Sessions are listed by start time, newest first, with the id breaking ties. Subagent sessions are included and marked `↳`, and carry a `parentId` in JSON. A page holds 50 sessions unless `--limit` asks for up to 500; repeat the command with the printed `--cursor` for the next one. Every read command takes `--json`. The CLI strips inline image bodies even when reading an older archive. An image shows as `[image 3f2a9c0d1b7e4455]`, and only `turnstash image 3f2a9c0d1b7e4455` fetches it: it saves the file to a temporary folder and prints the path.

### Lookups for coding agents

`turnstash find` answers "did we already have this, and how was it solved?" in one call. It prints one hit per session with its id and position, project, machine and date, the first request, the matching excerpt and where it comes from, how the session ended, and linked commits and pull requests. A plain question works: filler words are ignored, any other word can match, and the best message decides a session's place. Subagents and forks share one hit with their session, and the session that asks is left out. The answer holds at most 10 sessions and 8 KB.

`turnstash read <id>` prints the messages around `--position`, or the end of the session, with commands and their output. A page holds at most 50 items and 30,000 bytes. Cut text names the `--text-offset` that continues it, and the last line names the `--before` and `--after` of the neighbouring pages.

`turnstash mcp` offers the same two lookups as MCP tools over stdio. It needs the read token, best in the `read-token` file. A machine that is not enrolled needs `TURNSTASH_SERVER` and `TURNSTASH_READ_TOKEN` instead:

```sh
claude mcp add --scope user turnstash -- turnstash mcp
codex mcp add turnstash -- turnstash mcp
```

[The skill](skill/turnstash/SKILL.md) tells agents when to look. Copy `skill/turnstash` to `~/.claude/skills` or `~/.agents/skills`.

`find` and `read` replaced `turnstash search` and `turnstash sessions messages`.

**Analysis** and `turnstash insights` summarize usage in the selected window and point to examples of repeated edits, unusually long turns and cache rewrites. A retry means another edit to a file after a shell command that did more than inspect files. It does not imply failure. The model comparison excludes turns with requests outside the date range. Activity totals still include every request in the range. Suggestions require at least ten fully priced turns per model in the same task category and a difference of at least 25% in average cost per turn. The first model to answer gets the whole turn's cost. Compare outcomes on similar tasks before switching. These checks use archive counts and prices locally and send no transcript to a model.

`turnstash sql` runs one `SELECT` against stable views in the `analytics` schema: `sessions`, `requests`, `turns`, `messages`, `tools`, `machines`, `plans`, `commits`, `bookmarks`, `limit_samples`, `limit_hits`, `t3_threads` and `t3_runs`. A request's `cost_usd` comes from its active valuation and is null when unpriced. `select table_name, column_name from information_schema.columns where table_schema = 'analytics'` lists the columns. Pass `-` to read the query from stdin. The server runs it on a fresh connection as the `turnstash_reader` login role, which can read only those views. The connection is read-only and limited by `DB_STATEMENT_TIMEOUT_MS`. Results stop at `--limit` rows, 500 by default and at most 5000, and at 16 MB. `--json` prints `columns` and each row as an array in that order, so two columns with the same name both survive. A column holding a number that a JavaScript double cannot hold exactly, such as a large `numeric`, comes back as its decimal string. A number nested inside an array or JSON value comes back as a JSON number and can round, so cast it to text when its exact digits matter. The server creates that role at startup and derives its password from `DATABASE_URL`, so its database user needs the `CREATEROLE` privilege, which the Compose setup's user has. Without the role, the endpoint fails and everything else keeps working.

### Upgrade a Codeburn agent

Before replacing the old executable, run `codeburn schedule uninstall`. Keep the existing config and SQLite state together by setting `TURNSTASH_CONFIG_DIR` and `TURNSTASH_STATE_DIR` to their existing directories. On Linux and macOS, the old defaults are `~/.config/aqt-codeburn` and `~/.local/state/aqt-codeburn`, unless you changed the XDG directories. Replace any `CODEBURN_` environment variable prefix with `TURNSTASH_`, including provider overrides. Run `turnstash status` and confirm the existing enrollment, then run `turnstash sync` and reinstall the schedule. The new schedule uses the Turnstash name and saves those directory overrides. The rename does not move or delete existing data.

## Development

Turnstash is part of the aqt workspace. From the repository root:

```sh
bun install
mise run turnstash:db     # dev database on 5437, disposable test database on 5434
mise run turnstash:check  # lint, format, typecheck and every test
mise run turnstash:dev    # server on 4320 with ADMIN_TOKEN=dev, web UI with hot reload
```

Without mise, run the commands those tasks list in `tools/tasks/turnstash.toml`.
Web, API-schema, and analysis tests use Vitest; `vite.config.ts` lists them and
`bunfig.toml` excludes them from Bun. Bun runs every other test, because that code
uses Bun APIs. `mise run turnstash:test` runs the `test` script of every package, and
`bunx --no-install vp test run` from this directory runs only Vitest.

Before you change how `find` ranks or what the MCP tools say, run the [evals](apps/server/evals/README.md).

The server tests in `apps/server/test` truncate the separate, disposable `turnstash_test` database on port 5434. They ignore `DATABASE_URL`. Override `TEST_DATABASE_URL` only with a test database whose name ends in `_test`; the test helper rejects other names before migrations or truncation. Provider tests use anonymized fixtures under `packages/providers/test/fixtures`. Regenerate migrations with `bun run --cwd apps/server db:generate` after changing `apps/server/src/db/schema.ts`.

## Deleting a conversation

`DELETE /api/conversations/:id` purges the conversation, its messages, tool output, requests and raw records, and writes a tombstone. Agents download tombstones on every sync and skip those conversations; the server also refuses to re-ingest them. Deleting the source log on a machine never deletes the archived conversation.
