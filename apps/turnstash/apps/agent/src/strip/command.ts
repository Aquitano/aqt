import { hostEnvFromProcess } from "@aqt/turnstash-core";
import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { agentPaths } from "../config.ts";
import { AgentState } from "../state.ts";
import {
  bold,
  count,
  dim,
  formatBytes,
  mark,
  print,
  section,
  step,
  type Summary,
  table,
  tildify,
} from "../ui.ts";
import { findImage, storedImages } from "./images.ts";
import type { Tally } from "./rules.ts";
import { strip, type StripSummary } from "./strip.ts";

const host = hostEnvFromProcess();
const paths = agentPaths(host);
const home = (path: string) => tildify(path, host.home);

// How much of an image was left on average, over 1,898 images from real sessions.
const webpRatio = 0.15;

const days = (tally: Tally) =>
  tally.from === tally.to ? tally.from : `${tally.from} to ${tally.to}`;
const leftAlone = ({ files, errors }: StripSummary) => [
  files.unsynced === 0
    ? null
    : `${mark.warn} ${count(files.unsynced, "file")} left alone, not on the server in full. Run turnstash sync first.`,
  files.deleted === 0
    ? null
    : `${mark.warn} ${count(files.deleted, "file")} left alone, deleted on the server, so only this machine has them.`,
  files.touched === 0
    ? null
    : `${mark.warn} ${count(files.touched, "file")} left alone, changed just now.`,
  ...errors.map(({ path, error }) => `${mark.warn} Left alone: ${home(path)}: ${error}`),
];

const describePreview = (
  summary: StripSummary,
  idleDays: number,
  stored: { readonly files: number; readonly bytes: number },
): Summary => {
  const { idle, images, output, keys, examples, bytesBefore, onDisk } = summary;
  const left = bytesBefore - onDisk.images;
  const moved = [...keys.values()].reduce((total, bytes) => total + bytes, 0);
  const oneOutput = examples[0];
  return [
    `${count(idle, "session file")} not used for ${count(idleDays, "day")}: ${formatBytes(bytesBefore)}`,
    ...section(
      "Images that agents opened",
      images.items === 0
        ? ["None"]
        : [
            `${count(images.items, "copy", "copies")} of ${count(keys.size, "image")}, ${days(images)}`,
            `${bold(`Moving them out leaves about ${formatBytes(left)}`)}, ${formatBytes(onDisk.images)} less.`,
            `They become smaller WebP files, about ${formatBytes(moved * webpRatio)}, in ${home(paths.images)}`,
            `${dim(`(now ${count(stored.files, "file")}, ${formatBytes(stored.bytes)})`)}. In the session, a line stays that names the file:`,
            dim(
              `[This image was shown to you here … To see it, run: turnstash image ${keys.keys().next().value}]`,
            ),
            "The original resolution is gone afterwards. The server does not get images.",
          ],
    ),
    ...section(
      "Long output of commands, file reads and searches that worked",
      oneOutput === undefined
        ? ["None"]
        : [
            `${count(output.items, "output")}, ${days(output)}`,
            `${bold(`Cutting each to its last 2 KiB leaves about ${formatBytes(left - onDisk.output)}`)}, another ${formatBytes(onDisk.output)} less. The largest:`,
            ...table(
              examples.map(({ date, call, before, after }) => [
                dim(date),
                call,
                `${formatBytes(before)} → ${formatBytes(after)}`,
              ]),
              ["left", "left", "right"],
            ),
            "In the session, a line above the rest says what was cut:",
            dim("[This output was shown to you here in full … It ended with:]"),
            "This cannot be undone here. The server keeps the full text.",
          ],
    ),
    ...section("What stays", [
      "Your messages and the images you attached, replies, commands, edits, what subagents, MCP and all",
      "other tools returned, the full output of failed calls, and all usage. Sessions still resume.",
    ]),
    "",
    ...leftAlone(summary),
    `${bold("Nothing was changed.")} To do it:`,
    "  turnstash strip --move-images",
    "  turnstash strip --move-images --cut-output",
  ];
};

const describeApplied = (summary: StripSummary, stored: { readonly bytes: number }): Summary => [
  `Stripped ${count(summary.files.stripped, "session file")}: ${formatBytes(summary.bytesBefore)} → ${formatBytes(summary.bytesAfter)}`,
  summary.images.items === 0
    ? null
    : `Moved out ${count(summary.keys.size, "image")}. All images take ${formatBytes(stored.bytes)} in ${home(paths.images)}`,
  summary.output.items === 0 ? null : `Cut ${count(summary.output.items, "output")}`,
  ...leftAlone(summary),
];

const stripCommand = Command.make(
  "strip",
  {
    images: Flag.Boolean("move-images").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Move the images that agents opened into files of their own"),
    ),
    output: Flag.Boolean("cut-output").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Cut the output of commands, file reads and searches that worked to its last 2 KiB",
      ),
    ),
    days: Flag.Int("days").pipe(
      Flag.withDefault(14),
      Flag.withDescription("Only sessions that were not used for this many days"),
    ),
  },
  Effect.fn("cli.strip")(function* ({ images, output, days: idleDays }) {
    const apply = images || output;
    yield* step(
      "Reading old sessions",
      (report) =>
        Effect.gen(function* () {
          const summary = yield* strip({
            host,
            idleDays,
            apply,
            choices: apply ? { images, output } : { images: true, output: true },
            imagesDirectory: paths.images,
            onProgress: (done, total) => report("Reading old sessions", { done, total }),
          });
          return { summary, stored: yield* Effect.promise(() => storedImages(paths.images)) };
        }).pipe(Effect.provide(AgentState.layer(paths.stateDb))),
      ({ summary, stored }) =>
        apply ? describeApplied(summary, stored) : describePreview(summary, idleDays, stored),
    );
  }),
).pipe(
  Command.withDescription(
    "Show what old Claude Code and Codex sessions would lose without images and long output, and take it out when asked to",
  ),
);

const image = Command.make(
  "image",
  { key: Argument.String("key").pipe(Argument.withDescription("The key in the session")) },
  Effect.fn("cli.image")(function* ({ key }) {
    yield* print([yield* findImage(paths.images, key)]);
  }),
).pipe(Command.withDescription("Print the path of an image that turnstash strip moved out"));

export const stripCommands = [stripCommand, image] as const;
