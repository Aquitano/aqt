import { readFileSync, writeFileSync } from "node:fs";

const clockTicks = 100;
const mb = (bytes: number) => Math.round((bytes / 1_048_576) * 10) / 10;

interface ProcessReading {
  readonly rssBytes: number;
  readonly peakBytes: number;
  readonly cpuSeconds: number;
}

const readProcess = (pid: number): ProcessReading | null => {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const kb = (field: string) =>
      Number(new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(status)?.[1] ?? 0) * 1024;
    // Fields after the parenthesised command name; utime and stime are the 14th and 15th overall.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const cpuSeconds = (Number(fields[11]) + Number(fields[12])) / clockTicks;
    return { rssBytes: kb("VmRSS"), peakBytes: kb("VmHWM"), cpuSeconds };
  } catch {
    return null;
  }
};

/** Resets a process's peak RSS (VmHWM) so the next phase reports its own peak. */
export const resetPeak = (pid: number) => {
  try {
    writeFileSync(`/proc/${pid}/clear_refs`, "5");
  } catch {
    // The process already exited.
  }
};

interface ContainerReading {
  readonly anonBytes: number;
  readonly shmemBytes: number;
  readonly fileBytes: number;
  readonly cpuSeconds: number;
}

const readContainer = (cgroup: string): ContainerReading | null => {
  try {
    const stat = readFileSync(`${cgroup}/memory.stat`, "utf8");
    const field = (name: string) => Number(new RegExp(`^${name} (\\d+)`, "m").exec(stat)?.[1] ?? 0);
    const cpu = readFileSync(`${cgroup}/cpu.stat`, "utf8");
    const usage = Number(/^usage_usec (\d+)/m.exec(cpu)?.[1] ?? 0);
    return {
      anonBytes: field("anon"),
      shmemBytes: field("shmem"),
      fileBytes: field("file"),
      cpuSeconds: usage / 1e6,
    };
  } catch {
    return null;
  }
};

export interface TracePoint {
  readonly atSeconds: number;
  readonly phase: string;
  readonly serverRssMb: number | null;
  readonly agentRssMb: number | null;
  readonly dbAnonMb: number | null;
  readonly dbShmemMb: number | null;
  readonly dbFileMb: number | null;
}

export interface PhaseUse {
  readonly wallSeconds: number;
  readonly loadAverage: { readonly start: string; readonly end: string };
  readonly server: {
    readonly peakRssMb: number;
    readonly endRssMb: number;
    readonly cpuSeconds: number;
  };
  readonly db: {
    readonly peakAnonMb: number;
    readonly peakShmemMb: number;
    readonly cpuSeconds: number;
  };
}

const loadAverage = () => readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ");

/**
 * Samples the server, the current agent and the database container twice a second, and attributes peaks and CPU
 * time to named phases. Peak RSS comes from VmHWM after a reset, so it does not miss spikes between samples.
 */
export class Sampler {
  readonly trace: Array<TracePoint> = [];
  agentPid: number | null = null;
  private phase = "startup";
  private readonly origin = performance.now();
  private timer: ReturnType<typeof setInterval> | null = null;
  private phaseStart = { at: 0, load: "", serverCpu: 0, dbCpu: 0 };
  private dbPeak = { anon: 0, shmem: 0 };

  constructor(
    private readonly serverPid: number,
    private readonly cgroup: string,
  ) {}

  start() {
    this.timer = setInterval(() => this.sample(), 500);
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer);
  }

  private sample() {
    const server = readProcess(this.serverPid);
    const agent = this.agentPid === null ? null : readProcess(this.agentPid);
    const db = readContainer(this.cgroup);
    if (db !== null) {
      this.dbPeak.anon = Math.max(this.dbPeak.anon, db.anonBytes);
      this.dbPeak.shmem = Math.max(this.dbPeak.shmem, db.shmemBytes);
    }
    this.trace.push({
      atSeconds: Math.round(performance.now() - this.origin) / 1000,
      phase: this.phase,
      serverRssMb: server === null ? null : mb(server.rssBytes),
      agentRssMb: agent === null ? null : mb(agent.rssBytes),
      dbAnonMb: db === null ? null : mb(db.anonBytes),
      dbShmemMb: db === null ? null : mb(db.shmemBytes),
      dbFileMb: db === null ? null : mb(db.fileBytes),
    });
  }

  serverRssMb() {
    return mb(readProcess(this.serverPid)?.rssBytes ?? 0);
  }

  begin(phase: string) {
    this.phase = phase;
    resetPeak(this.serverPid);
    this.dbPeak = { anon: 0, shmem: 0 };
    this.phaseStart = {
      at: performance.now(),
      load: loadAverage(),
      serverCpu: readProcess(this.serverPid)?.cpuSeconds ?? 0,
      dbCpu: readContainer(this.cgroup)?.cpuSeconds ?? 0,
    };
    this.sample();
  }

  end(): PhaseUse {
    this.sample();
    const server = readProcess(this.serverPid);
    const db = readContainer(this.cgroup);
    const use: PhaseUse = {
      wallSeconds: Math.round(performance.now() - this.phaseStart.at) / 1000,
      loadAverage: { start: this.phaseStart.load, end: loadAverage() },
      server: {
        peakRssMb: mb(server?.peakBytes ?? 0),
        endRssMb: mb(server?.rssBytes ?? 0),
        cpuSeconds: Math.round(((server?.cpuSeconds ?? 0) - this.phaseStart.serverCpu) * 10) / 10,
      },
      db: {
        peakAnonMb: mb(this.dbPeak.anon),
        peakShmemMb: mb(this.dbPeak.shmem),
        cpuSeconds: Math.round(((db?.cpuSeconds ?? 0) - this.phaseStart.dbCpu) * 10) / 10,
      },
    };
    this.phase = "idle";
    return use;
  }
}

/** Finds the process a wrapper such as /usr/bin/time started, once it exists. */
export const childOf = async (pid: number): Promise<number | null> => {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
      const first = Number(children.split(" ")[0]);
      if (first > 0) return first;
    } catch {
      return null;
    }
    await Bun.sleep(20);
  }
  return null;
};

export interface TimeReport {
  readonly wallSeconds: number;
  readonly peakRssMb: number;
  readonly userSeconds: number;
  readonly systemSeconds: number;
  readonly exitCode: number;
}

/** Parses the report of `/usr/bin/time -v`. */
export const parseTimeReport = (text: string): TimeReport => {
  const field = (label: string) =>
    new RegExp(`${label}: (.+)$`, "m").exec(text)?.[1]?.trim() ?? "0";
  const wall = field("Elapsed \\(wall clock\\) time \\(h:mm:ss or m:ss\\)")
    .split(":")
    .reduce((total, part) => total * 60 + Number(part), 0);
  return {
    wallSeconds: Math.round(wall * 100) / 100,
    peakRssMb: mb(Number(field("Maximum resident set size \\(kbytes\\)")) * 1024),
    userSeconds: Number(field("User time \\(seconds\\)")),
    systemSeconds: Number(field("System time \\(seconds\\)")),
    exitCode: Number(field("Exit status")),
  };
};

export interface LatencySummary {
  readonly n: number;
  readonly errors: number;
  readonly firstMs: number | null;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly minMs: number | null;
  readonly maxMs: number | null;
  readonly statuses: ReadonlyArray<number>;
}

const percentile = (sorted: ReadonlyArray<number>, p: number) =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? null;

const round = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);

export const summarize = (
  samples: ReadonlyArray<{ readonly ms: number; readonly status: number }>,
  first: { readonly ms: number } | null,
): LatencySummary => {
  const ok = samples.filter((sample) => sample.status === 200).map((sample) => sample.ms);
  const sorted = ok.toSorted((a, b) => a - b);
  return {
    n: samples.length,
    errors: samples.length - ok.length,
    firstMs: round(first?.ms ?? null),
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    minMs: round(sorted[0] ?? null),
    maxMs: round(sorted.at(-1) ?? null),
    statuses: [...new Set(samples.map((sample) => sample.status))],
  };
};
