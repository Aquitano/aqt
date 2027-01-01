import { readFileSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { SQL } from "bun";
import { Schema } from "effect";

import { createDataset } from "./dataset.ts";

const { values: flags } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    size: { type: "string", default: "30m" },
    runs: { type: "string", default: "5" },
    root: { type: "string", default: join(tmpdir(), "turnstash-bench") },
    "db-memory": { type: "string" },
    keep: { type: "boolean", default: false },
  },
});

const sizeOf = (value: string) => {
  const match = /^(\d+(?:\.\d+)?)([mg])$/.exec(value);
  if (match === null) throw new Error(`--size takes a number and m or g, not ${value}`);
  return Number(match[1]) * (match[2] === "g" ? 1e9 : 1e6);
};
const size = sizeOf(flags.size);
const runs = Number(flags.runs);
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a whole number above 0");

const turnstash = resolve(import.meta.dir, "..");
const agentMain = join(turnstash, "apps/agent/src/main.ts");
const container = "turnstash-bench-db";
const adminToken = "bench-admin-token";

const runDir = join(
  resolve(flags.root),
  new Date().toISOString().slice(0, 19).replaceAll(":", "-"),
);
const home = join(runDir, "home");
const agentDir = join(runDir, "agent");
const summary = join(runDir, "summary.md");
await mkdir(home, { recursive: true });

const report = (text: string) => appendFile(summary, `${text}\n\n`);
const show = (values: ReadonlyArray<number>) =>
  values.map((value) => `${Number(value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2))}`);
const table = (
  title: string,
  header: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
) =>
  report(
    [
      `## ${title}\n`,
      `| ${header.join(" | ")} |`,
      `| ${header.map(() => "---").join(" | ")} |`,
      ...rows.map((row) => `| ${row.map((cell) => cell.replaceAll("|", "\\|")).join(" | ")} |`),
    ].join("\n"),
  );

const until = async (what: string, timeoutMs: number, ready: () => Promise<boolean>) => {
  const deadline = performance.now() + timeoutMs;
  while (!(await ready())) {
    if (performance.now() > deadline) throw new Error(`${what} after ${timeoutMs / 1000} s`);
    await Bun.sleep(250);
  }
};

const docker = async (...args: ReadonlyArray<string>) => {
  const proc = Bun.spawn(["docker", ...args], { stderr: "pipe" });
  const [out, error] = await Promise.all([proc.stdout.text(), proc.stderr.text()]);
  if ((await proc.exited) !== 0) throw new Error(`docker ${args[0]}: ${error.trim()}`);
  return out.trim();
};

const decodeCompose = Schema.decodeUnknownSync(
  Schema.Struct({
    services: Schema.Struct({
      db: Schema.Struct({
        image: Schema.String,
        command: Schema.Array(Schema.String),
        shm_size: Schema.String,
      }),
    }),
  }),
);

/** Starts the deployment's database, with its settings, on a free port. */
const startDatabase = async () => {
  const compose = await Bun.file(join(turnstash, "deploy/docker-compose.yml")).text();
  const { image, command, shm_size } = decodeCompose(Bun.YAML.parse(compose)).services.db;
  await docker("rm", "-f", "-v", container);
  await docker(
    "run",
    "-d",
    "--name",
    container,
    "-p",
    "127.0.0.1::5432",
    "--shm-size",
    shm_size,
    ...(flags["db-memory"] === undefined ? [] : ["--memory", flags["db-memory"]]),
    "-e",
    "POSTGRES_USER=turnstash",
    "-e",
    "POSTGRES_PASSWORD=bench",
    "-e",
    "POSTGRES_DB=turnstash",
    image,
    ...command,
  );
  const url = `postgres://turnstash:bench@${await docker("port", container, "5432")}/turnstash`;
  const db = new SQL({ url, max: 1 });
  await until("no answer from Postgres", 120_000, () =>
    db`select 1`.then(
      () => true,
      () => false,
    ),
  );
  await db`create extension if not exists pg_stat_statements`;
  const pid = await docker("inspect", "-f", "{{.State.Pid}}", container);
  const path = readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().split("::")[1] ?? "";
  return { db, url, cgroup: `/sys/fs/cgroup${path}` };
};

const freePort = () => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => {} } });
  probe.stop();
  return probe.port;
};
const serverUrl = `http://127.0.0.1:${freePort()}`;

const get = async (path: string) => {
  const started = performance.now();
  const response = await fetch(`${serverUrl}${path}`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`GET ${path} returned ${response.status}: ${body}`);
  return performance.now() - started;
};

const startServer = async (databaseUrl: string) => {
  const log = Bun.file(join(runDir, "server.log"));
  const server = Bun.spawn(["bun", "src/main.ts"], {
    cwd: join(turnstash, "apps/server"),
    env: {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      NODE_ENV: "production",
      DATABASE_URL: databaseUrl,
      ADMIN_TOKEN: adminToken,
      FILES_DIR: join(runDir, "files"),
      PORT: new URL(serverUrl).port,
      // The refresh fetches LiteLLM; the bundled catalog already prices the fixtures' models.
      PRICING_REFRESH_HOURS: "0",
    },
    stdout: log,
    stderr: log,
  });
  await until(`server not healthy, see ${log.name}`, 60_000, () =>
    fetch(`${serverUrl}/api/health`).then(
      (response) => response.ok,
      () => false,
    ),
  );
  return server;
};

const stateDir = join(agentDir, "state");
/** Runs the agent from source. Its home holds only the generated transcripts, so no real ones reach the run. */
const agent = async (...args: ReadonlyArray<string>) => {
  const proc = Bun.spawn(["bun", agentMain, ...args], {
    env: {
      PATH: process.env["PATH"],
      HOME: home,
      XDG_CONFIG_HOME: join(agentDir, "xdg"),
      XDG_STATE_HOME: join(agentDir, "xdg"),
      XDG_DATA_HOME: join(agentDir, "xdg"),
      XDG_CACHE_HOME: join(agentDir, "xdg"),
      TURNSTASH_CONFIG_DIR: join(agentDir, "config"),
      TURNSTASH_STATE_DIR: stateDir,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, error] = await Promise.all([proc.stdout.text(), proc.stderr.text()]);
  if ((await proc.exited) !== 0) throw new Error(`turnstash ${args[0]} failed: ${out}${error}`);
  const usage = proc.resourceUsage();
  return {
    peakMb: (usage?.maxRSS ?? 0) / 2 ** 20,
    cpuSeconds: Number(usage?.cpuTime.total ?? 0) / 1e6,
  };
};

/** A number that follows `name` in one of the kernel's text files. */
const kernelValue = (path: string, name: string) => {
  const match = new RegExp(`^${name}:?\\s+(\\d+)`, "m").exec(readFileSync(path, "utf8"));
  if (match === null) throw new Error(`${path} has no ${name}`);
  return Number(match[1]);
};

/** Memory and processor time of the server and the database, by phase. */
const createMeter = (serverPid: number, cgroup: string) => {
  const memory = (name: string) => kernelValue(`${cgroup}/memory.stat`, name) / 2 ** 20;
  const now = () => {
    // utime and stime, the 14th and 15th fields, in hundredths of a second. The name before them may hold spaces.
    const stat = readFileSync(`/proc/${serverPid}/stat`, "utf8").split(") ").at(-1)?.split(" ");
    return {
      serverMb: kernelValue(`/proc/${serverPid}/status`, "VmRSS") / 1024,
      serverCpu: (Number(stat?.[11]) + Number(stat?.[12])) / 100,
      processesMb: memory("anon"),
      sharedMb: memory("shmem"),
      databaseCpu: kernelValue(`${cgroup}/cpu.stat`, "usage_usec") / 1e6,
    };
  };
  const phase = async <A>(work: () => Promise<A>) => {
    // Resets the peak the kernel keeps for the server. Postgres has no such counter, so it is sampled.
    writeFileSync(`/proc/${serverPid}/clear_refs`, "5");
    let databasePeakMb = 0;
    const sample = () => {
      databasePeakMb = Math.max(databasePeakMb, memory("anon") + memory("shmem"));
    };
    const timer = setInterval(sample, 500);
    const before = now();
    const started = performance.now();
    try {
      const result = await work();
      const seconds = (performance.now() - started) / 1000;
      sample();
      const after = now();
      const use: ReadonlyArray<number> = [
        seconds,
        kernelValue(`/proc/${serverPid}/status`, "VmHWM") / 1024,
        after.serverCpu - before.serverCpu,
        databasePeakMb,
        after.databaseCpu - before.databaseCpu,
      ];
      return { result, use };
    } finally {
      clearInterval(timer);
    }
  };
  return { now, phase };
};

const minuteMs = 60_000;
const query = (params: Record<string, string>) => `?${new URLSearchParams(params).toString()}`;

const main = async (db: SQL, server: Awaited<ReturnType<typeof startServer>>, cgroup: string) => {
  const meter = createMeter(server.pid, cgroup);
  const started = Date.now();
  const load = loadavg().map((value) => value.toFixed(1));
  const dataset = await createDataset(home, size);
  const { written, sessions, largest, searchWord } = dataset;
  await report(
    `# Turnstash benchmark, ${new Date(started).toISOString()}\n\n${flags.size}: ${(written.bytes / 1e6).toFixed(1)} MB of transcripts, ${written.records} records, ${sessions.length} conversations, ${written.requests} requests; the largest conversation has ${largest.turns} turns. ${runs} runs per read. Load average ${load.join(" ")} at the start.`,
  );

  // Inserts and lists of different lengths count as one statement.
  const slowest = async (during: string) => {
    const rows = await db<
      Array<
        Record<"total" | "mean" | "calls" | "rows" | "buffers", number> & { readonly query: string }
      >
    >`
      with statements as (
        select *, regexp_replace(regexp_replace(regexp_replace(query, '\\s+', ' ', 'g'),
          '\\$\\d+(, \\$\\d+)*', '$n', 'g'), ' values \\(.*', ' values') as text
        from pg_stat_statements)
      select sum(total_exec_time) as total, sum(total_exec_time) / sum(calls)::float8 as mean,
        sum(calls)::float8 as calls, sum(rows)::float8 as rows,
        sum(shared_blks_hit + shared_blks_read)::float8 / sum(calls)::float8 as buffers,
        left(text, 240) as query
      from statements group by text order by total desc limit 8`;
    await table(
      `Slowest statements, ${during}`,
      ["total ms", "calls", "mean ms", "rows", "buffers per call", "query"],
      rows.map((row) =>
        show([row.total, row.calls, row.mean, row.rows, row.buffers]).concat(`\`${row.query}\``),
      ),
    );
    await db`select pg_stat_statements_reset()`;
  };

  // Drained once nothing waits for normalization and every request has its price.
  const drained = async () => {
    if (server.exitCode !== null || server.signalCode !== null)
      throw new Error("the server stopped, see server.log");
    const [queue] = await db<Array<{ waiting: number; failed: number }>>`
      select count(*)::int as waiting, count(*) filter (where attempts > 0)::int as failed
      from dirty_conversations`;
    if (queue === undefined || queue.failed > 0)
      throw new Error(`${queue?.failed} conversations fail to normalize, see server.log`);
    if (queue.waiting > 0) return false;
    const unpriced = await db<Array<unknown>>`
      select 1 from model_requests r
      where not exists (select 1 from valuations v where v.request_id = r.id and v.active) limit 1`;
    return unpriced.length === 0;
  };
  const drain = () => until("the worker is not done", 90 * minuteMs, drained);

  const phases: Array<ReadonlyArray<string>> = [];
  const syncAndDrain = async (name: string) => {
    const sync = await meter.phase(() => agent("sync"));
    phases.push([
      `${name} sync`,
      ...show([...sync.use, sync.result.peakMb, sync.result.cpuSeconds]),
    ]);
    phases.push([`${name} drain`, ...show((await meter.phase(drain)).use), "", ""]);
    await slowest(`${name} sync and drain`);
    const [stored] = await db<Array<Record<"records" | "conversations" | "requests", number>>>`
      select (select count(*)::int from source_records) as records,
        (select count(*)::int from conversations) as conversations,
        (select count(*)::int from model_requests) as requests`;
    if (
      stored?.records !== written.records ||
      stored.conversations !== sessions.length ||
      stored.requests !== written.requests
    )
      throw new Error(`stored ${JSON.stringify(stored)}, but wrote ${JSON.stringify(written)}`);
  };

  await agent("enroll", "--server", serverUrl, "--admin-token", adminToken, "--name", "bench");
  await db`select pg_stat_statements_reset()`;
  console.error("first sync");
  await syncAndDrain("first");

  // Production tables have been vacuumed many times. Right after a bulk load, reads would measure missing
  // statistics and visibility maps instead.
  await db`vacuum (analyze)`;
  const [database] = await db<Array<{ mb: number }>>`
    select pg_database_size(current_database()) / 1048576.0::float8 as mb`;
  const stateFiles = await readdir(stateDir);
  const stateBytes = stateFiles.reduce((sum, name) => sum + Bun.file(join(stateDir, name)).size, 0);
  const sizes = await db<
    Array<Record<"total" | "heap" | "toast" | "indexes", number> & { readonly name: string }>
  >`
    select relname as name, pg_total_relation_size(oid) / 1048576.0::float8 as total,
      pg_relation_size(oid) / 1048576.0::float8 as heap,
      coalesce(pg_total_relation_size(nullif(reltoastrelid, 0)), 0) / 1048576.0::float8 as toast,
      pg_indexes_size(oid) / 1048576.0::float8 as indexes
    from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'
    order by total desc limit 8`;
  await table(
    "Size on disk after the first drain",
    ["what", "total MB", "heap MB", "toast MB", "indexes MB"],
    [
      ["agent state", ...show([stateBytes / 2 ** 20]), "", "", ""],
      ["database", ...show([database?.mb ?? 0]), "", "", ""],
      ...sizes.map((row) => [row.name].concat(show([row.total, row.heap, row.toast, row.indexes]))),
    ],
  );

  const [longest] = await db<Array<{ id: string }>>`
    select id from conversations where conversation_key = ${largest.id}`;
  const since = (ms: number) => new Date(started - ms).toISOString();
  const windows = {
    "30m": since(30 * minuteMs),
    "30d": since(30 * 1440 * minuteMs),
    all: "2000-01-01T00:00:00.000Z",
  };
  const to = new Date(started + 60 * minuteMs).toISOString();
  const reads = [
    ...Object.entries(windows).flatMap(([window, from]) => [
      [`/stats, ${window}`, `/stats${query({ from, timeZone: "UTC" })}`],
      [`/stats/overall, ${window}`, `/stats/overall${query({ from, timeZone: "UTC" })}`],
      [`/stats/daily, ${window}`, `/stats/daily${query({ from, timeZone: "UTC" })}`],
      [`/limits/drain, ${window}`, `/limits/drain${query({ provider: "codex", from, to })}`],
      [`/limits/overview, ${window}`, `/limits/overview${query({ from })}`],
    ]),
    ["/limits/current", "/limits/current"],
    ["/conversations", "/conversations"],
    ["/conversations/:id/messages, largest", `/conversations/${longest?.id}/messages`],
    ["/search", `/search${query({ q: searchWord })}`],
  ] as const;
  const databaseWork = async () => {
    const [work] = await db<Array<Record<"ms" | "buffers", number>>>`
      select sum(total_exec_time) as ms, sum(shared_blks_hit + shared_blks_read)::float8 as buffers
      from pg_stat_statements`;
    return work ?? { ms: 0, buffers: 0 };
  };

  console.error("reads");
  await db`select pg_stat_statements_reset()`;
  const timings: Array<ReadonlyArray<string>> = [];
  const reading = await meter.phase(async () => {
    for (const [name, path] of reads) {
      const first = await get(`/api${path}`);
      const before = await databaseWork();
      const times: Array<number> = [];
      for (let run = 0; run < runs; run++) times.push(await get(`/api${path}`));
      const after = await databaseWork();
      const median = times.toSorted((a, b) => a - b)[Math.floor(runs / 2)] ?? 0;
      timings.push([
        name,
        ...show([
          first,
          median,
          (after.ms - before.ms) / runs,
          (after.buffers - before.buffers) / runs,
        ]),
      ]);
    }
  });
  phases.push(["reads", ...show(reading.use), "", ""]);
  await table(
    "Reads, per request",
    ["page", "first ms", "median ms", "database ms", "buffers"],
    timings,
  );
  await slowest("reads");
  const rest = meter.now();
  await table(
    "Memory after the reads",
    ["server MB", "Postgres processes MB", "Postgres shared MB"],
    [show([rest.serverMb, rest.processesMb, rest.sharedMb])],
  );

  console.error("second sync");
  await dataset.appendRecent();
  await syncAndDrain("second");
  await table(
    "Phases",
    [
      "phase",
      "seconds",
      "server peak MB",
      "server CPU s",
      "Postgres peak MB",
      "Postgres CPU s",
      "agent peak MB",
      "agent CPU s",
    ],
    phases,
  );
};

console.error(`running in ${runDir}`);
const { db, url, cgroup } = await startDatabase();
let server: Awaited<ReturnType<typeof startServer>> | null = null;
try {
  server = await startServer(url);
  await main(db, server, cgroup);
} finally {
  server?.kill("SIGKILL");
  await db.close();
  if (flags.keep) console.error(`kept ${container}, ${url}`);
  else {
    await docker("rm", "-f", "-v", container);
    await Promise.all([home, agentDir].map((path) => rm(path, { recursive: true, force: true })));
  }
}
console.log(summary);
