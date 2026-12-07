import type { AppendResult, Manifest, WindowName } from "./dataset.ts";
import type { LatencySummary, PhaseUse, TimeReport } from "./measure.ts";

export interface Statement {
  readonly query: string;
  readonly calls: number;
  readonly totalMs: number;
  readonly meanMs: number;
  readonly rows: number;
  readonly sharedHit: number;
  readonly sharedRead: number;
  readonly tempWritten: number;
}

export type DrainStatus = "drained" | "failing" | "timeout";

export interface Drain {
  readonly status: DrainStatus;
  readonly failing: number;
  readonly use: PhaseUse;
}

export interface Freshness {
  readonly expectedRequests: number;
  /** From sync start until /api/stats counts every appended request. */
  readonly visibleSeconds: number | null;
  /** Until those requests also carry a cost. */
  readonly pricedSeconds: number | null;
}

export interface SyncRound {
  readonly agent: TimeReport;
  readonly sync: PhaseUse;
  readonly drain: Drain;
  readonly append: AppendResult | null;
  readonly freshness: Freshness | null;
  readonly statements: {
    readonly sync: ReadonlyArray<Statement>;
    readonly drain: ReadonlyArray<Statement>;
  };
}

export interface ReadCell extends LatencySummary {
  readonly endpoint: string;
  readonly window: WindowName | "none";
  readonly rowsInWindow: number | null;
}

export interface Check {
  readonly name: string;
  readonly expected: number;
  readonly actual: number;
  readonly ok: boolean;
}

export interface TableSize {
  readonly table: string;
  readonly rows: number;
  readonly totalMb: number;
  readonly heapMb: number;
  readonly toastMb: number;
  readonly indexesMb: number;
}

export interface PlanSummary {
  readonly endpoint: string;
  readonly window: string;
  readonly durationMs: number;
  readonly query: string;
  readonly file: string;
}

export interface Results {
  readonly startedAt: string;
  finishedAt: string | null;
  readonly host: { readonly cpus: number; readonly memoryGb: number; readonly loadAtStart: string };
  readonly config: Record<string, string | number | boolean | null>;
  readonly dataset: Omit<Manifest, "conversations"> & {
    readonly largest: ReadonlyArray<{
      readonly provider: string;
      readonly mb: number;
      readonly records: number;
    }>;
    readonly ageMinutesAtStart: number;
  };
  checks: Array<Check>;
  /** Autovacuum's progress on the main tables when the first drain finished. */
  autovacuum: Array<{
    readonly table: string;
    readonly live: number;
    readonly dead: number;
    readonly modifiedSinceAnalyze: number;
    readonly lastAnalyze: string;
    readonly lastVacuum: string;
  }>;
  vacuumSeconds: number | null;
  serverIdleRssMb: number | null;
  rounds: { first?: SyncRound; incrementalA?: SyncRound; incrementalB?: SyncRound };
  reads: {
    idle: Array<ReadCell>;
    duringDrain: Array<ReadCell>;
    cliFloor: LatencySummary | null;
  };
  tables: Array<TableSize>;
  indexes: Array<{ readonly index: string; readonly mb: number }>;
  databaseMb: number | null;
  slowestPlans: Array<PlanSummary>;
  errors: Array<string>;
}

const cell = (value: number | null | undefined, digits = 0) =>
  value === null || value === undefined ? "n/a" : value.toFixed(digits);

const table = (header: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>) =>
  [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");

const roundRows = (results: Results) =>
  (
    [
      ["first sync", results.rounds.first],
      ["incremental A", results.rounds.incrementalA],
      ["incremental B (reads running)", results.rounds.incrementalB],
    ] as const
  ).flatMap(([name, round]) =>
    round === undefined
      ? []
      : [
          [
            name,
            cell(round.agent.wallSeconds, 1),
            cell(round.agent.peakRssMb),
            cell(round.agent.userSeconds + round.agent.systemSeconds, 1),
            cell(round.sync.server.peakRssMb),
            cell(round.drain.use.wallSeconds, 1),
            round.drain.status,
            cell(round.drain.use.server.peakRssMb),
            cell(round.sync.server.cpuSeconds + round.drain.use.server.cpuSeconds, 1),
            cell(round.sync.db.cpuSeconds + round.drain.use.db.cpuSeconds, 1),
            cell(Math.max(round.sync.db.peakAnonMb, round.drain.use.db.peakAnonMb)),
            cell(round.freshness?.visibleSeconds, 1),
          ],
        ],
  );

const readTable = (cells: ReadonlyArray<ReadCell>) =>
  table(
    [
      "endpoint",
      "window",
      "requests in window",
      "n",
      "errors",
      "first ms",
      "p50 ms",
      "p95 ms",
      "max ms",
    ],
    cells.map((read) => [
      read.endpoint,
      read.window,
      cell(read.rowsInWindow),
      `${read.n}`,
      `${read.errors}`,
      cell(read.firstMs),
      cell(read.p50Ms),
      cell(read.p95Ms),
      cell(read.maxMs),
    ]),
  );

const statementTable = (statements: ReadonlyArray<Statement>) =>
  table(
    ["total ms", "calls", "mean ms", "rows", "shared read", "query"],
    statements
      .slice(0, 5)
      .map((statement) => [
        cell(statement.totalMs),
        `${statement.calls}`,
        cell(statement.meanMs, 1),
        `${statement.rows}`,
        `${statement.sharedRead}`,
        `\`${statement.query.slice(0, 140).replaceAll("|", "\\|")}\``,
      ]),
  );

/** Renders the markdown summary that sits beside results.json. */
export const renderSummary = (results: Results): string => {
  const { dataset } = results;
  const sections = [
    `# Turnstash benchmark, ${results.startedAt}`,
    `Host: ${results.host.cpus} CPUs, ${results.host.memoryGb} GB RAM, load ${results.host.loadAtStart} at start. Every number below was measured in this run unless the column says otherwise.`,
    `## Dataset\n\n${dataset.totals.bytes / 1e9 >= 0.1 ? (dataset.totals.bytes / 1e9).toFixed(2) + " GB" : (dataset.totals.bytes / 1e6).toFixed(1) + " MB"} of JSONL, ${dataset.totals.records} records, ${dataset.totals.conversations} conversations, ${dataset.totals.requests} priced requests (Claude ${dataset.byProvider.claude.records} records, Codex ${dataset.byProvider.codex.records}). Largest: ${dataset.largest.map((entry) => `${entry.provider} ${entry.mb} MB`).join(", ")}. Windows end at the dataset anchor ${dataset.anchor}, ${dataset.ageMinutesAtStart} minutes before the run started.`,
    results.checks.length === 0
      ? ""
      : `## Checks\n\n${table(
          ["check", "expected", "actual", "ok"],
          results.checks.map((check) => [
            check.name,
            `${check.expected}`,
            `${check.actual}`,
            check.ok ? "yes" : "NO",
          ]),
        )}`,
    `## Sync and drain\n\nServer idle RSS after startup: ${cell(results.serverIdleRssMb)} MB.\n\n${table(
      [
        "round",
        "agent wall s",
        "agent peak MB",
        "agent CPU s",
        "server peak MB (sync)",
        "drain s after sync",
        "drain",
        "server peak MB (drain)",
        "server CPU s",
        "postgres CPU s",
        "postgres anon MB",
        "visible in /api/stats s",
      ],
      roundRows(results),
    )}`,
    `## Before the reads\n\nAutovacuum state when the first drain finished:\n\n${table(
      ["table", "live", "dead", "modified since analyze", "last analyze", "last vacuum"],
      results.autovacuum.map((row) => [
        row.table,
        `${row.live}`,
        `${row.dead}`,
        `${row.modifiedSinceAnalyze}`,
        row.lastAnalyze,
        row.lastVacuum,
      ]),
    )}\n\n${results.vacuumSeconds === null ? "The reads ran without a manual vacuum." : `\`VACUUM (ANALYZE)\` took ${results.vacuumSeconds} s before the reads, to match a database autovacuum has kept up with.`}`,
    `## Reads, idle worker\n\n${readTable(results.reads.idle)}\n\nCLI startup floor (\`turnstash --version\`): p50 ${cell(results.reads.cliFloor?.p50Ms)} ms.`,
    results.reads.duringDrain.length === 0
      ? ""
      : `## Reads while the worker drains incremental B\n\n${readTable(results.reads.duringDrain)}`,
    `## Slowest statements (auto_explain pass)\n\n${table(
      ["ms", "endpoint", "window", "plan file", "query"],
      results.slowestPlans.map((plan) => [
        cell(plan.durationMs, 1),
        plan.endpoint,
        plan.window,
        plan.file,
        `\`${plan.query.slice(0, 120).replaceAll("|", "\\|")}\``,
      ]),
    )}`,
    ...(
      [
        ["first sync", results.rounds.first],
        ["incremental A", results.rounds.incrementalA],
      ] as const
    ).flatMap(([name, round]) =>
      round === undefined
        ? []
        : [
            `## Top statements, ${name}, during sync\n\n${statementTable(round.statements.sync)}`,
            `## Top statements, ${name}, during drain\n\n${statementTable(round.statements.drain)}`,
          ],
    ),
    `## Database size\n\n${cell(results.databaseMb)} MB in total.\n\n${table(
      ["table", "rows", "total MB", "heap MB", "toast MB", "indexes MB"],
      results.tables
        .slice(0, 14)
        .map((size) => [
          size.table,
          `${size.rows}`,
          cell(size.totalMb),
          cell(size.heapMb),
          cell(size.toastMb),
          cell(size.indexesMb),
        ]),
    )}`,
    results.errors.length === 0
      ? ""
      : `## Errors\n\n${results.errors.map((error) => `- ${error}`).join("\n")}`,
  ];
  return `${sections.filter((section) => section !== "").join("\n\n")}\n`;
};
