import { mkdir, rm } from "node:fs/promises";
import { cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { Overall, Stats } from "@aqt/turnstash-api";
import { SQL, type Subprocess } from "bun";
import { Schema } from "effect";

import {
  type AppendResult,
  appendRecent,
  type DatasetScale,
  defaultRoot,
  generate,
  homeOf,
  type Manifest,
  parseSize,
  readManifest,
  removeAppends,
  type WindowName,
  windowNames,
  windowStart,
} from "./dataset.ts";
import { childOf, parseTimeReport, Sampler, summarize, type TimeReport } from "./measure.ts";
import {
  type Drain,
  type Freshness,
  type PlanSummary,
  type ReadCell,
  renderSummary,
  type Results,
  type Statement,
  type SyncRound,
  type TableSize,
} from "./report.ts";

const decodeOverall = Schema.decodeUnknownSync(Schema.fromJsonString(Overall));
const decodeStats = Schema.decodeUnknownSync(Schema.fromJsonString(Stats));

const ComposeFile = Schema.Struct({
  services: Schema.Struct({ db: Schema.Struct({ image: Schema.String }) }),
});

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    root: { type: "string", default: defaultRoot },
    "agent-state": { type: "string", default: "/var/tmp/turnstash-bench-agent" },
    generate: { type: "boolean", default: false },
    size: { type: "string", default: "1.6g" },
    giants: { type: "string", default: "2" },
    "giant-size": { type: "string", default: "110m" },
    days: { type: "string", default: "180" },
    seed: { type: "string", default: "1" },
    runs: { type: "string", default: "10" },
    "db-port": { type: "string", default: "55491" },
    "server-port": { type: "string", default: "4391" },
    "db-memory": { type: "string" },
    "drain-timeout": { type: "string", default: "5400" },
    keep: { type: "boolean", default: false },
    profile: { type: "boolean", default: false },
    "profile-agent": { type: "boolean", default: false },
    "skip-vacuum": { type: "boolean", default: false },
  },
});

const turnstash = resolve(import.meta.dir, "..");
const agentMain = join(turnstash, "apps/agent/src/main.ts");
const { image } = Schema.decodeUnknownSync(ComposeFile)(
  Bun.YAML.parse(await Bun.file(join(turnstash, "deploy/docker-compose.yml")).text()),
).services.db;
const container = "turnstash-bench-db";
const adminToken = "bench-admin-token";
const root = resolve(flags.root);
const home = homeOf(root);
const agentState = resolve(flags["agent-state"]);
const runs = Number(flags.runs);
const serverUrl = `http://127.0.0.1:${flags["server-port"]}`;
const databaseUrl = `postgres://turnstash:bench@127.0.0.1:${flags["db-port"]}/turnstash`;
const drainTimeoutMs = Number(flags["drain-timeout"]) * 1000;
const stamp = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
const resultsDir = join(root, "results", stamp);
const out = (name: string) => join(resultsDir, name);
// Profiles slow the work down, so a profiled run explains hot spots and its timings are not the baseline.
// Bun's profiler grows with the agent's work, by about 40 MB/s while it scans even when sampling every
// 10 ms, so the agent is only profiled on request and on a small dataset.
const profiler = (name: string, enabled: boolean) =>
  enabled
    ? [
        "--cpu-prof",
        "--cpu-prof-md",
        "--cpu-prof-interval=10000",
        `--cpu-prof-dir=${out("profiles")}`,
        `--cpu-prof-name=${name}`,
      ]
    : [];

const exec = async (command: ReadonlyArray<string>, allowFailure = false) => {
  const proc = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 && !allowFailure)
    throw new Error(`${command.join(" ")} exited ${code}: ${stderr.trim()}`);
  return { stdout, stderr, code };
};

const until = async (what: string, timeoutMs: number, ready: () => Promise<boolean>) => {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await ready().catch(() => false)) return;
    await Bun.sleep(250);
  }
  throw new Error(`${what} not ready after ${timeoutMs / 1000}s`);
};

const scale: DatasetScale = {
  totalBytes: parseSize(flags.size),
  giants: Number(flags.giants),
  giantBytes: parseSize(flags["giant-size"]),
  days: Number(flags.days),
  seed: Number(flags.seed),
};

const datasetOf = async (): Promise<Manifest> => {
  const existing = flags.generate ? null : await readManifest(root);
  if (existing !== null) {
    const cut = await removeAppends(root, existing);
    if (cut > 0) console.error(`removed earlier appends from ${cut} transcripts`);
    return existing;
  }
  console.error(`generating ${flags.size} under ${home}`);
  return generate(root, scale, Date.now());
};

const manifest = await datasetOf();
const anchorMs = Date.parse(manifest.anchor);
await mkdir(resultsDir, { recursive: true });
console.error(`results: ${resultsDir}`);

const { conversations, ...datasetSummary } = manifest;
const results: Results = {
  startedAt: new Date().toISOString(),
  finishedAt: null,
  host: {
    cpus: cpus().length,
    memoryGb: Math.round(totalmem() / 1e9),
    loadAtStart: (await Bun.file("/proc/loadavg").text()).split(" ").slice(0, 3).join(" "),
  },
  config: {
    root,
    agentState,
    image,
    sharedBuffers: "64MB",
    dbMemory: flags["db-memory"] ?? null,
    runs,
    workerIntervalMs: 2000,
    normalizeSettleMs: 10000,
    statementTimeoutMs: 30000,
    vacuumBeforeReads: !flags["skip-vacuum"],
    profiled: flags.profile || flags["profile-agent"],
  },
  dataset: {
    ...datasetSummary,
    largest: conversations
      .toSorted((a, b) => b.bytes - a.bytes)
      .slice(0, 5)
      .map((entry) => ({
        provider: entry.provider,
        mb: Math.round(entry.bytes / 1e6),
        records: entry.records,
      })),
    ageMinutesAtStart: Math.round((Date.now() - anchorMs) / 60_000),
  },
  checks: [],
  autovacuum: [],
  vacuumSeconds: null,
  serverIdleRssMb: null,
  rounds: {},
  reads: { idle: [], duringDrain: [], cliFloor: null },
  tables: [],
  indexes: [],
  databaseMb: null,
  slowestPlans: [],
  errors: [],
};
const flush = async () => {
  await Bun.write(out("results.json"), JSON.stringify(results, null, 2));
  await Bun.write(out("summary.md"), renderSummary(results));
};

const startDatabase = async () => {
  await exec(["docker", "rm", "-f", "-v", container], true);
  await exec([
    "docker",
    "run",
    "-d",
    "--name",
    container,
    "-p",
    `127.0.0.1:${flags["db-port"]}:5432`,
    // Parallel hash joins allocate in /dev/shm, as in the deployment Compose file.
    "--shm-size",
    "1g",
    ...(flags["db-memory"] === undefined ? [] : ["--memory", flags["db-memory"]]),
    "-e",
    "POSTGRES_USER=turnstash",
    "-e",
    "POSTGRES_PASSWORD=bench",
    "-e",
    "POSTGRES_DB=turnstash",
    image,
    "postgres",
    "-c",
    "shared_buffers=64MB",
    // The image preloads the first three; auto_explain stays off until the plan pass turns it on.
    "-c",
    "shared_preload_libraries=pg_search,pg_cron,pg_stat_statements,auto_explain",
  ]);
  const { stdout } = await exec(["docker", "inspect", "-f", "{{.Id}}", container]);
  const db = new SQL({ url: databaseUrl, max: 2 });
  await until(
    "postgres",
    120_000,
    async () => (await db<Array<{ one: number }>>`select 1 as one`).length === 1,
  );
  await db`create extension if not exists pg_stat_statements`;
  return { db, cgroup: `/sys/fs/cgroup/system.slice/docker-${stdout.trim()}.scope` };
};

const startServer = async () => {
  const server = Bun.spawn(["bun", ...profiler("server", flags.profile), "src/main.ts"], {
    cwd: join(turnstash, "apps/server"),
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      NODE_ENV: "production",
      DATABASE_URL: databaseUrl,
      ADMIN_TOKEN: adminToken,
      PORT: flags["server-port"],
      // The refresh fetches LiteLLM; the bundled catalog prices the generated models.
      PRICING_REFRESH_HOURS: "0",
    },
    stdout: Bun.file(out("server-stdout.txt")),
    stderr: Bun.file(out("server-stderr.txt")),
  });
  await until("server", 180_000, async () => {
    const response = await fetch(`${serverUrl}/api/health`);
    return response.ok;
  });
  return server;
};

const xdg = (name: string) => join(agentState, "xdg", name);
const agentEnv = {
  PATH: process.env["PATH"] ?? "",
  // A fake home keeps every other provider root, the Claude state file and T3 Code's database out of the run.
  HOME: home,
  XDG_CONFIG_HOME: xdg("config"),
  XDG_STATE_HOME: xdg("state"),
  XDG_DATA_HOME: xdg("data"),
  XDG_CACHE_HOME: xdg("cache"),
  TURNSTASH_CONFIG_DIR: join(agentState, "config"),
  TURNSTASH_STATE_DIR: join(agentState, "state"),
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  CODEX_HOME: join(home, ".codex"),
  TZ: "UTC",
};

const timedAgent = async (sampler: Sampler, label: string, args: ReadonlyArray<string>) => {
  const report = out(`agent-${label}-time.txt`);
  const proc = Bun.spawn(
    [
      "/usr/bin/time",
      "-v",
      "-o",
      report,
      "bun",
      ...profiler(`agent-${label}`, flags["profile-agent"]),
      agentMain,
      ...args,
    ],
    {
      env: agentEnv,
      stdout: Bun.file(out(`agent-${label}-stdout.txt`)),
      stderr: Bun.file(out(`agent-${label}-stderr.txt`)),
    },
  );
  sampler.agentPid = await childOf(proc.pid);
  await proc.exited;
  sampler.agentPid = null;
  const time: TimeReport = parseTimeReport(await Bun.file(report).text());
  if (time.exitCode !== 0) results.errors.push(`agent ${label} exited ${time.exitCode}`);
  return time;
};

const statementsOf = async (db: SQL, label: string): Promise<ReadonlyArray<Statement>> => {
  const rows = await db<Array<Statement & { readonly full: string }>>`
    select regexp_replace(query, '[[:space:]]+', ' ', 'g') as full,
      left(regexp_replace(query, '[[:space:]]+', ' ', 'g'), 400) as query,
      calls::int as calls,
      round(total_exec_time::numeric, 1)::float8 as "totalMs",
      round(mean_exec_time::numeric, 2)::float8 as "meanMs",
      rows::float8 as rows,
      shared_blks_hit::float8 as "sharedHit",
      shared_blks_read::float8 as "sharedRead",
      temp_blks_written::float8 as "tempWritten"
    from pg_stat_statements
    where dbid = (select oid from pg_database where datname = current_database())
    order by total_exec_time desc
    limit 25`;
  await Bun.write(
    out(`statements-${label}.txt`),
    rows
      .map(
        (row) =>
          `-- total ${row.totalMs} ms, ${row.calls} calls, mean ${row.meanMs} ms, rows ${row.rows}, shared hit ${row.sharedHit} read ${row.sharedRead}, temp written ${row.tempWritten}\n${row.full}\n`,
      )
      .join("\n"),
  );
  return rows.slice(0, 12).map(({ full: _full, ...statement }) => statement);
};

const resetStatements = (db: SQL) => db`select pg_stat_statements_reset()`;

// A failed normalization backs off for up to six hours, so the wait ends once only backed-off rows remain.
const waitForDrain = async (db: SQL, sampler: Sampler, phase: string): Promise<Drain> => {
  sampler.begin(phase);
  const deadline = performance.now() + drainTimeoutMs;
  let failing = 0;
  while (performance.now() < deadline) {
    const [queue] = await db<Array<{ dirty: number; failing: number; parked: boolean }>>`
      select count(*)::int as dirty,
        count(*) filter (where attempts > 0)::int as failing,
        coalesce(min(marked_at) > now() + interval '5 minutes', false) as parked
      from dirty_conversations`;
    failing = queue?.failing ?? 0;
    if (queue !== undefined && queue.dirty === 0) {
      const [unvalued] = await db<Array<{ count: number }>>`
        select count(*)::int as count from model_requests r
        where not exists (select 1 from valuations v where v.request_id = r.id and v.active)`;
      if (unvalued?.count === 0) return { status: "drained", failing, use: sampler.end() };
    } else if (queue !== undefined && queue.dirty === queue.failing && queue.parked) {
      return { status: "failing", failing, use: sampler.end() };
    }
    await Bun.sleep(1000);
  }
  return { status: "timeout", failing, use: sampler.end() };
};

const get = async (path: string) => {
  const started = performance.now();
  const response = await fetch(`${serverUrl}${path}`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  const body = await response.text();
  return { ms: performance.now() - started, status: response.status, body };
};

const query = (params: Record<string, string | null>) =>
  new URLSearchParams(
    Object.entries(params).flatMap(([key, value]): Array<[string, string]> =>
      value === null ? [] : [[key, value]],
    ),
  ).toString();

interface Endpoint {
  readonly name: string;
  readonly windowed: boolean;
  readonly path: (from: string | null) => string;
}

const endpoints: ReadonlyArray<Endpoint> = [
  {
    name: "/api/stats",
    windowed: true,
    path: (from) => `/api/stats?${query({ from, timeZone: "UTC" })}`,
  },
  {
    name: "/api/stats/overall",
    windowed: true,
    path: (from) => `/api/stats/overall?${query({ from, timeZone: "UTC" })}`,
  },
  {
    name: "/api/stats/daily",
    windowed: true,
    path: (from) => `/api/stats/daily?${query({ from, timeZone: "UTC" })}`,
  },
  {
    name: "/api/limits/drain",
    windowed: true,
    path: (from) =>
      `/api/limits/drain?${query({
        provider: "claude",
        from: from ?? "2020-01-01",
        to: new Date(Date.now() + 3_600_000).toISOString(),
      })}`,
  },
  {
    name: "/api/limits/overview",
    windowed: true,
    path: (from) => `/api/limits/overview?${query({ from })}`,
  },
  { name: "/api/limits/current", windowed: false, path: () => "/api/limits/current" },
];

const fromOf = (window: WindowName) => windowStart(window, anchorMs)?.toISOString() ?? null;

const requestsIn = async (from: string | null) => {
  const response = await get(`/api/stats/overall?${query({ from, timeZone: "UTC" })}`);
  if (response.status !== 200) return null;
  return decodeOverall(response.body).requests;
};

const timedCli = async (args: ReadonlyArray<string>) => {
  const started = performance.now();
  const proc = Bun.spawn(["bun", agentMain, ...args], {
    env: agentEnv,
    stdout: "ignore",
    stderr: "ignore",
  });
  const code = await proc.exited;
  return { ms: performance.now() - started, status: code === 0 ? 200 : 500 };
};

const cliStatsArgs = (from: string | null) => [
  "stats",
  ...(from === null ? [] : ["--from", from]),
  "--server",
  serverUrl,
  "--token",
  adminToken,
];

const measureCell = async (
  name: string,
  window: WindowName | "none",
  rowsInWindow: number | null,
  call: () => Promise<{ ms: number; status: number }>,
): Promise<ReadCell> => {
  const first = await call();
  const samples: Array<{ ms: number; status: number }> = [];
  for (let run = 0; run < runs; run++) samples.push(await call());
  return { endpoint: name, window, rowsInWindow, ...summarize(samples, first) };
};

const idleReads = async () => {
  for (const window of windowNames) {
    const from = fromOf(window);
    const rows = await requestsIn(from);
    for (const endpoint of endpoints.filter((candidate) => candidate.windowed)) {
      results.reads.idle.push(
        await measureCell(endpoint.name, window, rows, () => get(endpoint.path(from))),
      );
    }
    results.reads.idle.push(
      await measureCell("turnstash stats (CLI)", window, rows, () => timedCli(cliStatsArgs(from))),
    );
    await flush();
  }
  for (const endpoint of endpoints.filter((candidate) => !candidate.windowed))
    results.reads.idle.push(
      await measureCell(endpoint.name, "none", null, () => get(endpoint.path(null))),
    );
  const floor: Array<{ ms: number; status: number }> = [];
  for (let run = 0; run < runs; run++) floor.push(await timedCli(["--version"]));
  results.reads.cliFloor = summarize(floor, null);
};

// Cycles the 30-minute reads until the drain finishes, so every cell sees the worker at work.
const readsWhileDraining = async (done: () => boolean) => {
  const from = fromOf("30m");
  const samples = new Map<string, Array<{ ms: number; status: number }>>();
  while (!done())
    for (const endpoint of endpoints) {
      if (done()) break;
      const sample = await get(endpoint.path(from));
      samples.set(endpoint.name, [...(samples.get(endpoint.name) ?? []), sample]);
    }
  return endpoints.map((endpoint): ReadCell => ({
    endpoint: endpoint.name,
    window: endpoint.windowed ? "30m" : "none",
    rowsInWindow: null,
    ...summarize(samples.get(endpoint.name) ?? [], null),
  }));
};

const pollFreshness = async (append: AppendResult, done: () => boolean): Promise<Freshness> => {
  const started = performance.now();
  let visibleSeconds: number | null = null;
  while (!done() || visibleSeconds === null) {
    const response = await get(`/api/stats?${query({ from: append.startedAt, timeZone: "UTC" })}`);
    if (response.status === 200) {
      const { overall } = decodeStats(response.body);
      if (overall.requests >= append.requests) {
        visibleSeconds ??= (performance.now() - started) / 1000;
        if (overall.unpricedRequests === 0)
          return {
            expectedRequests: append.requests,
            visibleSeconds,
            pricedSeconds: (performance.now() - started) / 1000,
          };
      }
    }
    if (performance.now() - started > drainTimeoutMs) break;
    await Bun.sleep(500);
  }
  return { expectedRequests: append.requests, visibleSeconds, pricedSeconds: null };
};

const syncRound = async (
  db: SQL,
  sampler: Sampler,
  label: string,
  append: AppendResult | null,
  whileDraining: ((done: () => boolean) => Promise<void>) | null,
): Promise<SyncRound> => {
  await resetStatements(db);
  let drained = false;
  const freshness = append === null ? null : pollFreshness(append, () => drained);
  sampler.begin(`${label}-sync`);
  const agent = await timedAgent(sampler, label, ["sync"]);
  const sync = sampler.end();
  const syncStatements = await statementsOf(db, `${label}-sync`);
  await resetStatements(db);
  const draining = waitForDrain(db, sampler, `${label}-drain`).finally(() => {
    drained = true;
  });
  const concurrent = whileDraining === null ? null : whileDraining(() => drained);
  const drain = await draining;
  await concurrent;
  const drainStatements = await statementsOf(db, `${label}-drain`);
  return {
    agent,
    sync,
    drain,
    append,
    freshness: freshness === null ? null : await freshness,
    statements: { sync: syncStatements, drain: drainStatements },
  };
};

const check = (name: string, expected: number, actual: number) =>
  results.checks.push({ name, expected, actual, ok: expected === actual });

const checkFirstSync = async (db: SQL) => {
  const [counts] = await db<
    Array<{
      records: number;
      conversations: number;
      requests: number;
      failing: number;
    }>
  >`
    select (select count(*)::int from source_records) as records,
      (select count(*)::int from conversations) as conversations,
      (select count(*)::int from model_requests) as requests,
      (select count(*)::int from dirty_conversations where attempts > 0) as failing`;
  const unpriced = await get(`/api/stats/overall?${query({ timeZone: "UTC" })}`);
  const unpricedCount = decodeOverall(unpriced.body).unpricedRequests;
  check("source_records = generated lines", manifest.totals.records, counts?.records ?? -1);
  check(
    "conversations = generated sessions",
    manifest.totals.conversations,
    counts?.conversations ?? -1,
  );
  check("model_requests = generated requests", manifest.totals.requests, counts?.requests ?? -1);
  check("unpriced requests", 0, unpricedCount);
  check("conversations failing to normalize", 0, counts?.failing ?? -1);
};

const autovacuumState = (db: SQL) =>
  db<Results["autovacuum"]>`
    select relname as "table", n_live_tup::float8 as live, n_dead_tup::float8 as dead,
      n_mod_since_analyze::float8 as "modifiedSinceAnalyze",
      coalesce(greatest(last_autoanalyze, last_analyze)::text, 'never') as "lastAnalyze",
      coalesce(greatest(last_autovacuum, last_vacuum)::text, 'never') as "lastVacuum"
    from pg_stat_user_tables
    where relname in ('source_records', 'messages', 'model_requests', 'valuations', 'conversations', 'tool_executions')
    order by relname`;

// Production tables have been vacuumed and analyzed many times; a bulk load has not, which changes plans and
// turns index-only scans into heap fetches.
const vacuum = async (db: SQL) => {
  const started = performance.now();
  await db`vacuum (analyze)`;
  return Math.round(performance.now() - started) / 1000;
};

const sizes = async (db: SQL) => {
  const tables = await db<Array<TableSize>>`
    select c.relname as "table", greatest(c.reltuples, 0)::float8 as rows,
      round(pg_total_relation_size(c.oid) / 1048576.0, 1)::float8 as "totalMb",
      round(pg_relation_size(c.oid) / 1048576.0, 1)::float8 as "heapMb",
      round(coalesce(pg_total_relation_size(nullif(c.reltoastrelid, 0)), 0) / 1048576.0, 1)::float8 as "toastMb",
      round(pg_indexes_size(c.oid) / 1048576.0, 1)::float8 as "indexesMb"
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
    order by pg_total_relation_size(c.oid) desc`;
  results.tables = tables;
  results.indexes = await db<Array<{ index: string; mb: number }>>`
    select indexrelname as index, round(pg_relation_size(indexrelid) / 1048576.0, 1)::float8 as mb
    from pg_stat_user_indexes order by pg_relation_size(indexrelid) desc limit 25`;
  const [database] = await db<Array<{ mb: number }>>`
    select round(pg_database_size(current_database()) / 1048576.0)::float8 as mb`;
  results.databaseMb = database?.mb ?? null;
};

const logEntry =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \S+ \[\d+\] (?:LOG|WARNING|ERROR|FATAL|STATEMENT|DETAIL|HINT|CONTEXT): /;

// Runs every read once with auto_explain logging each statement's analyzed plan, then files the plans by read.
const explainPass = async (db: SQL) => {
  const since = new Date(Date.now() - 1000).toISOString();
  const settings = [
    ["auto_explain.log_min_duration", "0"],
    ["auto_explain.log_analyze", "on"],
    ["auto_explain.log_buffers", "on"],
    ["auto_explain.log_timing", "on"],
  ] as const;
  for (const [name, value] of settings) await db.unsafe(`alter system set ${name} = '${value}'`);
  await db`select pg_reload_conf()`;
  await Bun.sleep(500);
  for (const window of windowNames) {
    const from = fromOf(window);
    for (const endpoint of endpoints.filter(
      (candidate) => candidate.windowed || window === "all",
    )) {
      await db.unsafe(
        `select 'bench-explain|${endpoint.name}|${endpoint.windowed ? window : "none"}' as marker`,
      );
      await get(endpoint.path(from));
    }
  }
  for (const [name] of settings) await db.unsafe(`alter system reset ${name}`);
  await db`select pg_reload_conf()`;
  const { stderr } = await exec(["docker", "logs", "--since", since, container]);
  const entries: Array<string> = [];
  for (const line of stderr.split("\n")) {
    if (logEntry.test(line) || entries.length === 0) entries.push(line);
    else entries[entries.length - 1] += `\n${line}`;
  }
  const byRead = new Map<string, Array<{ durationMs: number; text: string; query: string }>>();
  let current: string | null = null;
  for (const entry of entries) {
    const marker = /bench-explain\|([^|']+)\|([^|']+)'/.exec(entry);
    if (marker !== null) {
      current = `${marker[1]}|${marker[2]}`;
      continue;
    }
    const duration = /duration: ([\d.]+) ms {2}plan:/.exec(entry);
    if (current === null || duration === null) continue;
    const queryText =
      /Query Text: ([\s\S]*?)\n\s*(?:Query Parameters:|[A-Z][a-zA-Z ]+ {2}\(cost=|->|[A-Z][a-zA-Z ]+ \()/.exec(
        entry,
      );
    byRead.set(current, [
      ...(byRead.get(current) ?? []),
      {
        durationMs: Number(duration[1]),
        text: entry,
        query: (queryText?.[1] ?? entry.split("\n")[1] ?? "").replace(/\s+/g, " ").trim(),
      },
    ]);
  }
  await mkdir(out("explain"), { recursive: true });
  const slowest: Array<PlanSummary> = [];
  for (const [read, plans] of byRead) {
    const [endpoint = "", window = ""] = read.split("|");
    const file = `explain/${endpoint.replace(/^\/api\//, "").replaceAll("/", "-")}__${window}.txt`;
    const sorted = plans.toSorted((a, b) => b.durationMs - a.durationMs);
    await Bun.write(out(file), sorted.map((plan) => plan.text).join("\n\n"));
    for (const plan of sorted.slice(0, 2))
      slowest.push({
        endpoint,
        window,
        durationMs: plan.durationMs,
        query: plan.query.slice(0, 600),
        file,
      });
  }
  results.slowestPlans = slowest.toSorted((a, b) => b.durationMs - a.durationMs).slice(0, 15);
};

let server: Subprocess | null = null;
let sampler: Sampler | null = null;
let db: SQL | null = null;
try {
  const database = await startDatabase();
  db = database.db;
  server = await startServer();
  sampler = new Sampler(server.pid, database.cgroup);
  sampler.start();
  await Bun.sleep(10_000);
  results.serverIdleRssMb = sampler.serverRssMb();
  await flush();

  await rm(agentState, { recursive: true, force: true });
  await mkdir(agentState, { recursive: true });
  const enrolled = await timedAgent(sampler, "enroll", [
    "enroll",
    "--server",
    serverUrl,
    "--admin-token",
    adminToken,
    "--name",
    "bench",
  ]);
  if (enrolled.exitCode !== 0) throw new Error("enrollment failed; see agent-enroll-stderr.txt");

  console.error("first sync");
  results.rounds.first = await syncRound(db, sampler, "first", null, null);
  await checkFirstSync(db);
  results.autovacuum = await autovacuumState(db);
  if (!flags["skip-vacuum"]) results.vacuumSeconds = await vacuum(db);
  await sizes(db);
  await flush();

  console.error("idle reads");
  await idleReads();
  await flush();

  console.error("incremental A");
  const appendA = await appendRecent(root, manifest, 1);
  results.rounds.incrementalA = await syncRound(db, sampler, "incremental-a", appendA, null);
  await flush();

  console.error("incremental B with reads");
  const appendB = await appendRecent(root, manifest, 2);
  let duringDrain: Array<ReadCell> = [];
  results.rounds.incrementalB = await syncRound(
    db,
    sampler,
    "incremental-b",
    appendB,
    async (done) => {
      duringDrain = await readsWhileDraining(done);
    },
  );
  results.reads.duringDrain = duringDrain;
  await flush();

  console.error("explain pass");
  await explainPass(db);
} catch (error) {
  results.errors.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
} finally {
  sampler?.stop();
  if (sampler !== null) await Bun.write(out("trace.json"), JSON.stringify(sampler.trace));
  server?.kill("SIGTERM");
  // The server writes its profiles while it exits, which takes a while for a large heap.
  await Promise.race([server?.exited, Bun.sleep(flags.profile ? 120_000 : 10_000)]);
  server?.kill("SIGKILL");
  await db?.close();
  if (!flags.keep) await exec(["docker", "rm", "-f", "-v", container], true);
  results.finishedAt = new Date().toISOString();
  await flush();
  console.error(`summary: ${out("summary.md")}`);
}
