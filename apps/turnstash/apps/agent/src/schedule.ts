import { configHome, type HostEnv } from "@aqt/turnstash-core";
import { Effect, FileSystem, Path, Schema } from "effect";

import { runCommand } from "./command.ts";
import { agentPaths, ensureParentDirectory } from "./config.ts";

export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
  command: Schema.String,
  exitCode: Schema.Int,
  message: Schema.String,
}) {}

const launchdLabel = "me.aquitano.turnstash";
const systemdUnit = "turnstash";
const windowsTask = "aqt-turnstash";

const run = Effect.fn("Schedule.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly allowFailure?: boolean } = {},
) {
  const { stdout, stderr, exitCode } = yield* runCommand(command, args);
  if (exitCode !== 0 && options.allowFailure !== true) {
    const commandLine = [command, ...args].join(" ");
    const detail = stderr.trim();
    return yield* new CommandFailed({
      command: commandLine,
      exitCode,
      message: `${commandLine} exited ${exitCode}${detail === "" ? "" : `: ${detail}`}`,
    });
  }
  return { exitCode, stdout };
});

const escapeXml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The words that start this CLI: the standalone executable, or Bun and the script. */
export type ScheduleTarget = readonly [string, ...ReadonlyArray<string>];

// Bun on Windows does not open /dev/null.
const emptyFile = process.platform === "win32" ? "NUL" : "/dev/null";

export const currentTarget = (): ScheduleTarget =>
  Bun.isStandaloneExecutable
    ? [process.execPath]
    : // As the script's first line has it, so no .env or bunfig.toml of the current folder is loaded.
      [process.execPath, "--no-env-file", `--config=${emptyFile}`, process.argv[1] ?? ""];

const scheduleEnvironmentKeys = [
  "PATH",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_DATA_HOME",
  "TURNSTASH_CONFIG_DIR",
  "TURNSTASH_STATE_DIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CONFIG_DIRS",
  "TURNSTASH_DESKTOP_SESSIONS_DIR",
  "CODEX_HOME",
  "OPENCODE_DATA_DIR",
  "OPENCODE_DB_PREFIX",
  "TURNSTASH_CURSOR_DB",
  "TURNSTASH_COPILOT_SESSION_STATE_DIR",
  "TURNSTASH_COPILOT_SESSION_STORE_DB",
  "TURNSTASH_COPILOT_GLOBAL_STORAGE_DIR",
  "TURNSTASH_COPILOT_WORKSPACE_STORAGE_DIR",
  "GEMINI_SESSIONS_DIR",
  "GEMINI_DIR",
  "PI_SESSIONS_DIR",
  "OMP_SESSIONS_DIR",
  "ANTIGRAVITY_DATA_DIR",
  "TURNSTASH_T3_STATE_DB",
] as const;

const ScheduledSync = Schema.fromJsonString(
  Schema.Struct({
    command: Schema.NonEmptyArray(Schema.String),
    everyMinutes: Schema.Int,
    environment: Schema.Record(Schema.String, Schema.String),
  }),
);

const decodeScheduledSync = Schema.decodeUnknownEffect(ScheduledSync);

const scheduledSyncPath = (host: HostEnv) => `${agentPaths(host).configFile}.schedule.json`;

/** Releases up to 0.13.0 had the scheduler run this script, so it goes once the new schedule is in place. */
export const removeOldRunner = Effect.fn("Schedule.removeOldRunner")(function* (host: HostEnv) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(`${agentPaths(host).configFile}.schedule.js`, { force: true });
});

/** Saves what a scheduled sync runs, and returns the command for the scheduler. */
export const writeScheduledSync = Effect.fn("Schedule.writeScheduledSync")(function* (
  host: HostEnv,
  target: ScheduleTarget,
  everyMinutes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const environment: Record<string, string> = { HOME: host.home };
  for (const key of scheduleEnvironmentKeys) {
    const value = host.env[key];
    if (value !== undefined) environment[key] = value;
  }
  const file = scheduledSyncPath(host);
  yield* ensureParentDirectory(file);
  yield* fs.writeFileString(
    file,
    JSON.stringify({ command: [...target, "sync"], everyMinutes, environment }, null, 2),
    { mode: 0o600 },
  );
  yield* fs.chmod(file, 0o600);
  return [...target, "schedule", "run", file] as const;
});

/** Runs the saved sync and returns its exit code. */
export const runScheduledSync = Effect.fn("Schedule.run")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const { command, environment } = yield* decodeScheduledSync(yield* fs.readFileString(file));
  return Bun.spawnSync([...command], {
    env: { ...process.env, ...environment },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  }).exitCode;
});

const plist = (
  command: ReadonlyArray<string>,
  everySeconds: number,
) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${launchdLabel}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((word) => `    <string>${escapeXml(word)}</string>`).join("\n")}
  </array>
  <key>StartInterval</key><integer>${everySeconds}</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/tmp/${launchdLabel}.log</string>
  <key>StandardErrorPath</key><string>/tmp/${launchdLabel}.log</string>
</dict>
</plist>
`;

const systemdArgument = (value: string) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$")}"`;

const systemdService = (command: ReadonlyArray<string>) => `[Unit]
Description=aqt-turnstash sync

[Service]
Type=oneshot
ExecStart=${command.map(systemdArgument).join(" ")}
`;

const systemdTimer = (everyMinutes: number) => `[Unit]
Description=aqt-turnstash sync every ${everyMinutes} minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=${everyMinutes}min
Persistent=true

[Install]
WantedBy=timers.target
`;

// schtasks takes the battery settings only from XML. conhost gives the sync a console without a window.
const windowsTaskXml = (host: HostEnv, command: ReadonlyArray<string>, everyMinutes: number) =>
  `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <TimeTrigger>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Repetition><Interval>PT${everyMinutes}M</Interval></Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author"><LogonType>InteractiveToken</LogonType></Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(`${host.env["SystemRoot"] ?? "C:\\Windows"}\\System32\\conhost.exe`)}</Command>
      <Arguments>--headless ${escapeXml(command.map((word) => `"${word}"`).join(" "))}</Arguments>
    </Exec>
  </Actions>
</Task>
`;

const launchdPlistPath = (host: HostEnv) =>
  `${host.home}/Library/LaunchAgents/${launchdLabel}.plist`;
const systemdDir = (host: HostEnv) => `${configHome(host)}/systemd/user`;
const launchdDomain = () => `gui/${process.getuid?.() ?? 501}`;

export const installSchedule = Effect.fn("Schedule.install")(function* (
  host: HostEnv,
  target: ScheduleTarget,
  everyMinutes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const command = yield* writeScheduledSync(host, target, everyMinutes);
  switch (host.os) {
    case "darwin": {
      const file = launchdPlistPath(host);
      yield* fs.makeDirectory(path.dirname(file), { recursive: true });
      yield* fs.writeFileString(file, plist(command, everyMinutes * 60));
      yield* run("launchctl", ["bootout", launchdDomain(), file], { allowFailure: true });
      yield* run("launchctl", ["bootstrap", launchdDomain(), file]);
      return file;
    }
    case "linux": {
      const directory = systemdDir(host);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(`${directory}/${systemdUnit}.service`, systemdService(command));
      yield* fs.writeFileString(`${directory}/${systemdUnit}.timer`, systemdTimer(everyMinutes));
      yield* run("systemctl", ["--user", "daemon-reload"]);
      yield* run("systemctl", ["--user", "enable", "--now", `${systemdUnit}.timer`]);
      return `${directory}/${systemdUnit}.timer`;
    }
    case "win32": {
      const file = `${scheduledSyncPath(host)}.xml`;
      const xml = windowsTaskXml(host, command, everyMinutes);
      yield* fs.writeFile(file, Buffer.from(`\uFEFF${xml}`, "utf16le"));
      yield* run("schtasks", ["/Create", "/F", "/TN", windowsTask, "/XML", file]).pipe(
        Effect.ensuring(fs.remove(file, { force: true }).pipe(Effect.ignore)),
      );
      return windowsTask;
    }
  }
});

const ask = (program: string, args: ReadonlyArray<string>) =>
  run(program, args, { allowFailure: true });

/** Whether the scheduler starts a sync with this very CLI, and at this interval when one is given. */
export const isScheduled = Effect.fn("Schedule.isScheduled")(function* (
  host: HostEnv,
  target: ScheduleTarget,
  wantedMinutes?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = scheduledSyncPath(host);
  if (!(yield* fs.exists(file))) return false;
  const { command, everyMinutes } = yield* decodeScheduledSync(yield* fs.readFileString(file));
  if (wantedMinutes !== undefined && everyMinutes !== wantedMinutes) return false;
  if (command.join("\0") !== [...target, "sync"].join("\0")) return false;
  switch (host.os) {
    case "darwin":
      return (
        (yield* ask("launchctl", ["print", `${launchdDomain()}/${launchdLabel}`])).exitCode === 0
      );
    case "linux": {
      const timer = `${systemdUnit}.timer`;
      const enabled = yield* ask("systemctl", ["--user", "is-enabled", timer]);
      const active = yield* ask("systemctl", ["--user", "is-active", timer]);
      return enabled.exitCode === 0 && active.exitCode === 0;
    }
    case "win32": {
      const task = yield* ask("schtasks", ["/Query", "/TN", windowsTask, "/XML"]);
      return task.exitCode === 0 && !task.stdout.includes("<Enabled>false</Enabled>");
    }
  }
});

export const uninstallSchedule = Effect.fn("Schedule.uninstall")(function* (host: HostEnv) {
  const fs = yield* FileSystem.FileSystem;
  yield* removeOldRunner(host);
  switch (host.os) {
    case "darwin": {
      const file = launchdPlistPath(host);
      yield* run("launchctl", ["bootout", launchdDomain(), file], { allowFailure: true });
      yield* fs.remove(file, { force: true });
      yield* fs.remove(scheduledSyncPath(host), { force: true });
      return;
    }
    case "linux": {
      const directory = systemdDir(host);
      yield* run("systemctl", ["--user", "disable", "--now", `${systemdUnit}.timer`], {
        allowFailure: true,
      });
      yield* fs.remove(`${directory}/${systemdUnit}.timer`, { force: true });
      yield* fs.remove(`${directory}/${systemdUnit}.service`, { force: true });
      yield* run("systemctl", ["--user", "daemon-reload"], { allowFailure: true });
      yield* fs.remove(scheduledSyncPath(host), { force: true });
      return;
    }
    case "win32": {
      yield* run("schtasks", ["/Delete", "/F", "/TN", windowsTask], { allowFailure: true });
      yield* fs.remove(scheduledSyncPath(host), { force: true });
      return;
    }
  }
});
