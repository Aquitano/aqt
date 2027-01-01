#!/usr/bin/env -S bun --no-env-file --config=/dev/null
import { hostname } from "node:os";
import { parseArgs, styleText } from "node:util";

import {
  hostEnvFromProcess,
  MachineId,
  providerIds,
  providerLabels,
  type SourceProvider,
  type SourceRoot,
} from "@aqt/turnstash-core";
import { normalizers, sourceProviders } from "@aqt/turnstash-providers";
import { BunHttpClient, BunRuntime, BunServices } from "@effect/platform-bun";
import {
  Clock,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Redacted,
  Result,
  Runtime,
  Schema,
} from "effect";
import { Argument, CliError, Command, Flag, Prompt } from "effect/cli";

import pkg from "../package.json" with { type: "json" };
import { archiveCommands } from "./archive.ts";
import { collect, type CollectSummary, imagesReadKey } from "./collect.ts";
import {
  agentPaths,
  type AgentConfig,
  checkConnection,
  readConfig,
  writeConfig,
} from "./config.ts";
import { findCommands } from "./find.ts";
import { type CommitSyncSummary, syncCommits } from "./git.ts";
import { type ImageSyncSummary, syncImages } from "./images.ts";
import { type LimitSyncSummary, syncLimits } from "./limits.ts";
import { mcp } from "./mcp.ts";
import { Providers, providersLayer } from "./providers.ts";
import { apiClientFor, beginPush, type PushProgress, type PushSummary } from "./push.ts";
import {
  currentTarget,
  installSchedule,
  isScheduled,
  removeOldRunner,
  runScheduledSync,
  uninstallSchedule,
} from "./schedule.ts";
import { tryLock } from "./sqlite.ts";
import { AgentState, type RejectionReason } from "./state.ts";
import { syncT3, type T3SyncSummary } from "./t3.ts";
import {
  ago,
  bold,
  count,
  dim,
  formatBytes,
  formatNumber,
  formatTime,
  mark,
  print,
  type Report,
  section,
  step,
  type Summary,
  table,
  tildify,
  withSpinner,
} from "./ui.ts";

const version = pkg.version;
const host = hostEnvFromProcess();
const paths = agentPaths(host);
const home = (path: string) => tildify(path, host.home);

const withState = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(AgentState.layer(paths.stateDb)));

const errorText = (error: Error & { readonly _tag: string }) => {
  const message = error.message === "" ? error._tag : error.message;
  return error.cause instanceof Error ? `${message}: ${error.cause.message}` : message;
};

const connectHint =
  "This machine is not connected. In TurnStash, open Settings > Machines > Enrol machine, then run turnstash connect here and paste the command it shows.";
const notEnrolledHint = `${mark.warn} ${connectHint}`;
const retryHint = "retry them with turnstash sync --retry-refused";

const rejectionLabels: Record<RejectionReason, string> = {
  "batch-limit": "larger than a batch",
  refused: "refused by the server",
  "read-limit": "too large to read",
};

const describeCollect = (summary: CollectSummary, dryRun: boolean): Summary => {
  const scanned = providerIds.flatMap((provider) => {
    const counts = summary.byProvider[provider];
    return counts === undefined ? [] : [{ provider, ...counts }];
  });
  const sources = scanned.reduce((total, { streams }) => total + streams, 0);
  const found =
    summary.records === 0 ? "No new records" : `Found ${count(summary.records, "new record")}`;
  return [
    `${found} in ${count(sources, "source")}${dryRun ? dim(" (dry run, nothing saved)") : ""}`,
    ...table(
      scanned
        .filter(({ records }) => records > 0)
        .map(({ provider, records }) => [providerLabels[provider], formatNumber(records)]),
      ["left", "right"],
    ),
    ...summary.errors.map(
      (error) =>
        `${mark.warn} ${providerLabels[error.provider]} ${home(error.path)}: ${error.error}`,
    ),
  ];
};

const describePush = (summary: PushSummary): Summary => {
  const sent = summary.accepted + summary.duplicates + summary.replaced;
  const details = [
    summary.replaced > 0 ? `${formatNumber(summary.replaced)} updated` : null,
    summary.duplicates > 0 ? `${formatNumber(summary.duplicates)} already stored` : null,
  ].filter((detail) => detail !== null);
  return [
    sent === 0
      ? "Nothing new to push"
      : `Pushed ${count(sent, "record")} in ${count(summary.batches, "batch", "batches")}${details.length > 0 ? dim(` (${details.join(", ")})`) : ""}`,
    summary.requeued > 0
      ? dim(`Re-sent ${count(summary.requeued, "record")} an earlier agent version set aside`)
      : null,
    summary.tombstones > 0
      ? dim(`Skipping ${count(summary.tombstones, "conversation")} deleted on the server`)
      : null,
    summary.refused > 0
      ? `${mark.warn} The server refused ${count(summary.refused, "record")}: see turnstash doctor, or ${retryHint}`
      : null,
  ];
};

const describeLost = (lost: number) =>
  lost === 0
    ? null
    : `${mark.warn} ${count(lost, "image")} cannot be sent: the session is gone or changed, the server lacks its record, or a proxy refuses the size`;

const describeImages = ({ sent, bytes, waiting, lost, error }: ImageSyncSummary): Summary => [
  sent === 0 ? "No new images" : `Sent ${count(sent, "image")} (${formatBytes(bytes)})`,
  error === null ? null : `${mark.warn} Could not send images: ${error}`,
  waiting === 0 ? null : dim(`${count(waiting, "image")} left for the next sync`),
  describeLost(lost),
];

/**
 * People delete local sessions once this says that all images are sent. `readAt` has an entry for each provider: when
 * its sessions were last read, "" if some could not be, and null if that never finished.
 */
const imageStatus = (
  { waiting, lost }: { readonly waiting: number; readonly lost: number },
  readAt: ReadonlyArray<string | null>,
  tooLarge: number,
) => {
  const open = [
    waiting === 0 ? null : `${count(waiting, "image")} waiting to be sent`,
    lost === 0 ? null : `${count(lost, "image")} not on the server`,
    readAt.includes(null) ? "not checked yet, run turnstash sync" : null,
    readAt.includes("")
      ? "unknown: some sessions could not be read, turnstash sync names them"
      : null,
    tooLarge === 0 ? null : `unknown for ${count(tooLarge, "record")} too large to read`,
  ].filter((line) => line !== null);
  if (open.length > 0) return styleText("yellow", open.join(", "));
  const [oldest] = readAt.filter((at) => at !== null).toSorted();
  return oldest === undefined ? "none" : `all sent, as of ${formatTime(oldest)}`;
};

const describeLinked = ({ commits, repositories }: CommitSyncSummary) => {
  if (repositories === 0) return "No git repositories to link";
  const across = `across ${count(repositories, "repository", "repositories")}`;
  return commits === 0
    ? `No new commits ${across}`
    : `Linked ${count(commits, "new or changed commit")} ${across}`;
};

const describeCommits = (summary: CommitSyncSummary): Summary => [
  describeLinked(summary),
  ...summary.errors.map((error) => `${mark.warn} git ${home(error.path)}: ${error.error}`),
];

const describeLimits = ({ readings, accepted, error }: LimitSyncSummary): Summary =>
  error !== null
    ? [`${mark.warn} Could not send plan limits: ${error}`]
    : readings === 0
      ? ["No Claude plan limits on this machine"]
      : [accepted === 0 ? "Claude plan limits unchanged" : "Sent Claude plan limits"];

const describeT3 = ({ found, threads, runs, error }: T3SyncSummary): Summary =>
  error !== null
    ? [`${mark.warn} Could not send T3 Code threads: ${error}`]
    : !found
      ? ["No T3 Code state on this machine"]
      : threads === 0 && runs === 0
        ? ["T3 Code threads unchanged"]
        : [`Sent ${count(threads, "T3 Code thread")} and ${count(runs, "run")}`];

const describeConfigWritten = (headline: string) =>
  print([
    `${mark.done} ${headline}`,
    dim(`  Config written to ${home(paths.configFile)}`),
    dim("  Next: turnstash sync"),
  ]);

const enabledProviders = ({ disabledProviders = [] }: AgentConfig) =>
  providerIds.filter((provider) => !disabledProviders.includes(provider));

const parseEvery = (value: string): Option.Option<number> => {
  const match = /^(\d+)\s*(m|min|h)?$/.exec(value.trim());
  if (!match) return Option.none();
  const amount = Number(match[1]);
  return amount > 0 ? Option.some(match[2] === "h" ? amount * 60 : amount) : Option.none();
};

const enroll = Command.make(
  "enroll",
  {
    server: Flag.String("server").pipe(
      Flag.withDescription("Server URL, e.g. https://turnstash.example.com"),
    ),
    adminToken: Flag.Redacted("admin-token").pipe(
      Flag.withDescription("ADMIN_TOKEN configured on the server"),
    ),
    name: Flag.String("name").pipe(
      Flag.optional,
      Flag.withDescription("Machine name shown in the UI (default: hostname)"),
    ),
  },
  Effect.fn("cli.enroll")(function* (flags) {
    yield* checkConnection(paths);
    const client = yield* apiClientFor(flags.server, flags.adminToken, { retry: false });
    const machineName = Option.getOrElse(flags.name, () => hostname());
    const response = yield* withSpinner(`Enrolling ${machineName} with ${flags.server}`, () =>
      client.admin.enroll({
        payload: { name: machineName, os: host.os, arch: process.arch, agentVersion: version },
      }),
    );
    yield* writeConfig(paths.configFile, {
      serverUrl: flags.server,
      machineId: response.machineId,
      machineName,
      token: response.token,
    });
    yield* describeConfigWritten(`Enrolled ${machineName} ${dim(response.machineId)}`);
  }),
).pipe(Command.withDescription("Register this machine with the server and store its token"));

class ConnectError extends Schema.TaggedError<ConnectError>()("ConnectError", {
  message: Schema.String,
}) {}

const Connection = Schema.Struct({
  server: Schema.NonEmptyString,
  "machine-id": MachineId,
  token: Schema.NonEmptyString,
});

const decodeConnection = Schema.decodeUnknownEffect(Connection);

/** Reads the command from Settings without echoing it, so its token stays out of the shell history and the process list. */
const askForConnection = Effect.gen(function* () {
  const pasted = yield* Prompt.run(
    Prompt.Hidden({ message: "Paste the command TurnStash shows (hidden)" }),
  );
  return parseArgs({
    args: Redacted.value(pasted).trim().split(/\s+/),
    options: {
      server: { type: "string" },
      "machine-id": { type: "string" },
      token: { type: "string" },
    },
    strict: false,
  }).values;
});

const connect = Command.make(
  "connect",
  {
    server: Flag.String("server").pipe(Flag.optional, Flag.withDescription("Server URL")),
    machineId: Flag.String("machine-id").pipe(Flag.withSchema(MachineId), Flag.optional),
    token: Flag.Redacted("token").pipe(
      Flag.optional,
      Flag.withDescription("Machine token created in Settings > Machines"),
    ),
  },
  Effect.fn("cli.connect")(function* (flags) {
    const given = {
      server: Option.getOrUndefined(flags.server),
      "machine-id": Option.getOrUndefined(flags.machineId),
      token: Option.getOrUndefined(Option.map(flags.token, Redacted.value)),
    };
    const isGiven = Object.values(given).some((value) => value !== undefined);
    const connection = yield* decodeConnection(isGiven ? given : yield* askForConnection).pipe(
      // The reason a value does not fit could quote the token.
      Effect.mapError(
        () =>
          new ConnectError({
            message:
              "Connecting needs --server, --machine-id and --token, as in the command from Settings > Machines.",
          }),
      ),
    );
    const identity = { serverUrl: connection.server, machineId: connection["machine-id"] };
    const existing = yield* checkConnection(paths, identity);
    yield* writeConfig(paths.configFile, {
      ...existing,
      ...identity,
      machineName: existing?.machineName ?? hostname(),
      token: connection.token,
    });
    yield* describeConfigWritten(`Connected to machine ${identity.machineId}`);
  }),
).pipe(
  Command.withDescription(
    "Store the credentials of a machine enrolled in the web UI; without flags it asks for the command shown there",
  ),
);

const reportPush =
  (report: Report) =>
  ({ sent, total }: PushProgress) =>
    report("Pushing records", { done: sent, total });

const sync = Command.make(
  "sync",
  {
    provider: Flag.Literals("provider", providerIds).pipe(
      Flag.optional,
      Flag.withDescription("Only scan one provider"),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Scan and report without writing state or pushing"),
    ),
    pushDuringScan: Flag.Boolean("push-during-scan").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Push queued records during the scan to reduce peak disk use"),
    ),
    retryRefused: Flag.Boolean("retry-refused").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Send records the server refused earlier once more"),
    ),
  },
  Effect.fn("cli.sync")(function* (flags) {
    const config = yield* readConfig(paths.configFile);
    // Two syncs would read every session twice and send each other's batches again.
    if (!flags.dryRun && !(yield* tryLock(`${paths.stateDb}.lock`)))
      return yield* print([
        `${mark.warn} Another sync is running on this machine, so this one did nothing`,
      ]);
    yield* withState(
      Effect.gen(function* () {
        const state = yield* AgentState.Service;
        const providers = Option.match(flags.provider, {
          onNone: () => enabledProviders(config),
          onSome: (provider) => [provider],
        });
        const client = yield* apiClientFor(config.serverUrl, Redacted.make(config.token));
        const upload = yield* beginPush(
          client,
          { machineId: config.machineId, agentVersion: version },
          { retryRefused: flags.retryRefused && !flags.dryRun },
        );
        if (upload.requeued !== null) {
          yield* print([`${mark.done} Re-queued ${count(upload.requeued, "refused record")}`]);
        }
        yield* step(
          "Scanning transcripts",
          (report) =>
            collect({
              host,
              providers,
              dryRun: flags.dryRun,
              onCommit: flags.pushDuringScan
                ? (records) => upload.onCommit(records, reportPush(report))
                : undefined,
              onProgress: ({ provider, scanned, total }) =>
                report(
                  `Scanning ${providerLabels[provider]}`,
                  total === 0 ? undefined : { done: scanned, total },
                ),
            }),
          (summary) => describeCollect(summary, flags.dryRun),
        );
        if (flags.dryRun) return;
        yield* step("Pushing records", (report) => upload.finish(reportPush(report)), describePush);
        yield* state.setMeta("last_sync_at", DateTime.formatIso(yield* DateTime.now));
        yield* step(
          "Sending images",
          (report) =>
            syncImages(client, config.machineId, host, (progress) =>
              report("Sending images", progress),
            ),
          describeImages,
        );
        yield* step(
          "Linking commits",
          () => syncCommits(client, config.machineId),
          describeCommits,
        );
        if (providers.includes("claude"))
          yield* step(
            "Reading plan limits",
            () => syncLimits(client, config.machineId, host),
            describeLimits,
          );
        yield* step(
          "Reading T3 Code threads",
          () => syncT3(client, config.machineId, host, providers),
          describeT3,
        );
      }),
    );
  }, Effect.scoped),
).pipe(Command.withDescription("Collect new transcript records and push them to the server"));

const status = Command.make(
  "status",
  {},
  Effect.fn("cli.status")(function* () {
    const config = yield* readConfig(paths.configFile);
    const { machineName, machineId, serverUrl } = config;
    yield* withState(
      Effect.gen(function* () {
        const state = yield* AgentState.Service;
        // Read first: whatever a sync finds after this time is not covered by it, and shows up in the counts below.
        const imagesReadAt = yield* Effect.forEach(enabledProviders(config), (provider) =>
          state.getMeta(imagesReadKey(provider)),
        );
        const pending = yield* state.pendingCount();
        const pendingBytes = yield* state.pendingBytes();
        const images = yield* state.imageCounts();
        const rejected = yield* state.rejectedRecords();
        const lastSync = yield* state.getMeta("last_sync_at");
        const now = yield* Clock.currentTimeMillis;
        yield* print([
          ...table([
            [dim("Machine"), `${machineName}  ${dim(machineId)}`],
            [dim("Server"), serverUrl],
            [
              dim("Last sync"),
              lastSync === null
                ? styleText("yellow", "never")
                : `${ago(lastSync, now)}  ${dim(formatTime(lastSync))}`,
            ],
            [
              dim("Outbox"),
              pending === 0
                ? "empty"
                : styleText(
                    "yellow",
                    `${count(pending, "record")} (${formatBytes(pendingBytes)}) waiting to be pushed`,
                  ),
            ],
            [
              dim("Images"),
              imageStatus(
                images,
                imagesReadAt,
                rejected.filter(({ reason }) => reason === "read-limit").length,
              ),
            ],
          ]),
          describeLost(images.lost),
          rejected.length > 0
            ? `${mark.warn} ${count(rejected.length, "record")} will not be sent: see turnstash doctor`
            : null,
          rejected.some((rejection) => rejection.reason === "refused")
            ? dim(`  Refused by the server: ${retryHint}`)
            : null,
        ]);
      }),
    );
  }),
).pipe(Command.withDescription("Show enrolment, outbox and last sync"));

const checkRoot = Effect.fn("cli.doctor.checkRoot")(function* (
  source: SourceProvider,
  root: SourceRoot,
) {
  const fs = yield* FileSystem.FileSystem;
  const row = (icon: string, detail: string, muted = false) => [
    `${icon} ${muted ? dim(root.label) : root.label}`,
    muted ? dim(detail) : detail,
    dim(home(root.path)),
  ];
  if (!(yield* fs.exists(root.path).pipe(Effect.orElseSucceed(() => false))))
    return row(mark.idle, "not found", true);
  const discovered = yield* source.discover(root).pipe(Effect.result);
  if (Result.isFailure(discovered))
    return row(mark.fail, styleText("red", discovered.failure._tag));
  const found = discovered.success.length;
  return row(found > 0 ? mark.done : mark.idle, count(found, "source"), found === 0);
});

const outboxHealth = Effect.gen(function* () {
  const state = yield* AgentState.Service;
  const pending = yield* state.pendingCount();
  const rejected = yield* state.rejectedRecords();
  return [
    pending === 0
      ? `${mark.done} Nothing waiting to be pushed`
      : `${mark.idle} ${count(pending, "record")} waiting for the next sync`,
    ...rejected.map(
      (rejection) =>
        `${mark.warn} ${rejectionLabels[rejection.reason]}: ${providerLabels[rejection.provider]} ${rejection.streamId} #${rejection.recordKey} ${dim(`(${formatBytes(rejection.bytes)})`)}`,
    ),
    rejected.some((rejection) => rejection.reason === "refused")
      ? dim(`  Refused records: ${retryHint}`)
      : null,
  ];
});

const serverHealth = ({ serverUrl, token }: AgentConfig) =>
  Effect.gen(function* () {
    const client = yield* apiClientFor(serverUrl, Redacted.make(token), { retry: false });
    return yield* withSpinner(`Checking ${serverUrl}`, () => client.system.health()).pipe(
      Effect.match({
        onSuccess: (health) =>
          `${mark.done} ${serverUrl}  ${dim(`version ${health.version} · ${count(health.dirtyConversations, "conversation")} queued`)}`,
        onFailure: (error) => `${mark.fail} ${serverUrl}  ${styleText("red", errorText(error))}`,
      }),
    );
  });

const doctor = Command.make(
  "doctor",
  {},
  Effect.fn("cli.doctor")(function* () {
    const { sources } = yield* Providers;
    const roots = yield* withSpinner("Looking for transcripts", () =>
      Effect.forEach(sources, (source) =>
        Effect.forEach(source.roots(host), (root, index) =>
          checkRoot(source, root).pipe(
            Effect.map((row) => [index === 0 ? providerLabels[source.id] : "", ...row]),
          ),
        ),
      ),
    );
    const config = yield* readConfig(paths.configFile).pipe(
      Effect.map(Option.some),
      Effect.catchTag("NotEnrolled", () => Effect.succeedNone),
    );
    const enrolled = Option.isSome(config)
      ? [
          ...section("Outbox", yield* withState(outboxHealth)),
          ...section("Server", [yield* serverHealth(config.value)]),
        ]
      : ["", notEnrolledHint];
    yield* print([
      `${bold(`turnstash ${version}`)} ${dim(`${host.os}/${process.arch}`)}`,
      ...table([
        [dim("Config"), home(paths.configFile)],
        [dim("State"), home(paths.stateDb)],
      ]),
      ...section("Transcripts", table(roots.flat(), ["left", "left", "right"])),
      ...enrolled,
    ]);
  }),
).pipe(Command.withDescription("Check provider roots, outbox and server connectivity"));

const intervalFormat = "minutes such as 15m or hours such as 1h";
const every = Flag.String("every").pipe(
  Flag.withDefault("15m"),
  Flag.filterMap(parseEvery, () => intervalFormat),
  Flag.withDescription("Interval, e.g. 15m or 1h"),
);

class ScheduleError extends Schema.TaggedError<ScheduleError>()("ScheduleError", {
  message: Schema.String,
}) {}

const requireConnection = readConfig(paths.configFile).pipe(
  Effect.catchTag("NotEnrolled", () => Effect.fail(new ScheduleError({ message: connectHint }))),
);

const scheduleInstall = Command.make(
  "install",
  { every },
  Effect.fn("cli.schedule.install")(function* (flags) {
    yield* requireConnection;
    const installed = yield* installSchedule(host, currentTarget(), flags.every);
    yield* removeOldRunner(host);
    yield* print([
      `${mark.done} Syncing every ${count(flags.every, "minute")}  ${dim(home(installed))}`,
    ]);
  }),
).pipe(
  Command.withDescription(
    "Install a launchd, systemd or Task Scheduler job that runs turnstash sync",
  ),
);

const scheduleStatus = Command.make(
  "status",
  {
    every: Flag.String("every").pipe(
      Flag.filterMap(parseEvery, () => intervalFormat),
      Flag.optional,
      Flag.withDescription("Also check that it syncs at this interval, e.g. 15m"),
    ),
  },
  Effect.fn("cli.schedule.status")(function* (flags) {
    yield* requireConnection;
    const wanted = Option.getOrUndefined(flags.every);
    if (!(yield* isScheduled(host, currentTarget(), wanted))) {
      const interval = wanted === undefined ? "by itself" : `every ${count(wanted, "minute")}`;
      return yield* new ScheduleError({
        message: `This turnstash does not sync ${interval}. Run: turnstash schedule install${wanted === undefined ? "" : ` --every ${wanted}m`}`,
      });
    }
    yield* print([`${mark.done} The scheduled sync is on`]);
  }),
).pipe(Command.withDescription("Check that the scheduled sync is on; exits with 1 when it is not"));

const scheduleRun = Command.make(
  "run",
  { file: Argument.String("file") },
  Effect.fn("cli.schedule.run")(function* ({ file }) {
    const exitCode = yield* runScheduledSync(file);
    yield* Effect.sync(() => process.exit(exitCode));
  }),
).pipe(Command.withDescription("What the scheduler runs"), Command.unlisted);

const scheduleUninstall = Command.make(
  "uninstall",
  {},
  Effect.fn("cli.schedule.uninstall")(function* () {
    yield* uninstallSchedule(host);
    yield* print([`${mark.done} Removed the scheduled sync`]);
  }),
).pipe(Command.withDescription("Remove the scheduled sync job"));

const schedule = Command.make("schedule").pipe(
  Command.withDescription("Manage the periodic sync job"),
  Command.withSubcommands([scheduleInstall, scheduleStatus, scheduleUninstall, scheduleRun]),
);

const cli = Command.make("turnstash").pipe(
  Command.withDescription(
    "Collects AI coding-agent transcripts and usage on this machine, syncs them to your aqt-turnstash server and reads the archive back",
  ),
  Command.withSubcommands([
    enroll,
    connect,
    sync,
    status,
    doctor,
    schedule,
    ...findCommands,
    mcp,
    ...archiveCommands,
  ]),
);

// Failures are printed as one line below; this fails the process without the runtime printing
// the error again as a log with a stack trace.
class Reported extends Schema.TaggedError<Reported>()("Reported", {}) {
  override readonly [Runtime.errorReported] = false;
}

const describeFailure = (error: Error & { readonly _tag: string }) =>
  `${mark.fail} ${errorText(error)}  ${dim(error._tag)}`;

const main = Command.run(cli, { version }).pipe(
  Effect.catchTag("NotEnrolled", () => Console.error(notEnrolledHint)),
  Effect.catchIf(
    (error) => !CliError.isCliError(error),
    (error) =>
      Console.error(describeFailure(error)).pipe(Effect.andThen(Effect.fail(new Reported()))),
  ),
  Effect.provide(
    Layer.mergeAll(
      BunServices.layer,
      BunHttpClient.layer,
      providersLayer(sourceProviders, normalizers),
    ),
  ),
);

// A reader that stops early, as in `turnstash sessions export <id> | head`, closes stdout. The rest of
// the output has nowhere to go, but the command still finishes its work instead of crashing.
process.stdout.on("error", (error) => {
  if (!("code" in error && error.code === "EPIPE")) throw error;
});

BunRuntime.runMain(main);
