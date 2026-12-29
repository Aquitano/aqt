import type { HostEnv, SourceDescriptor, SourceProvider, SourceRoot } from "@aqt/turnstash-core";
import { Effect, FileSystem, Stream } from "effect";

import { distinctRoots, joinFrom } from "../roots.ts";
import { walkFiles } from "../walk.ts";
import { firstJsonObject } from "./normalize.ts";

const sessionFile = /^[^/]+\/chats\/session-[^/]*\.jsonl?$/;

const headBytes = 64 * 1024;

const roots = (host: HostEnv): ReadonlyArray<SourceRoot> => {
  const sessionsDir = host.env["GEMINI_SESSIONS_DIR"];
  const geminiDir = host.env["GEMINI_DIR"];
  return distinctRoots([
    ...(sessionsDir ? [{ path: sessionsDir, label: "GEMINI_SESSIONS_DIR" }] : []),
    ...(geminiDir ? [{ path: joinFrom(host, geminiDir, "tmp"), label: "GEMINI_DIR" }] : []),
    ...(host.home ? [{ path: joinFrom(host, host.home, ".gemini", "tmp"), label: "tmp" }] : []),
  ]);
};

const readHead = Effect.fn("Gemini.readHead")(function* (absolutePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stream(absolutePath, { bytesToRead: headBytes }).pipe(
    Stream.decodeText(),
    Stream.mkString,
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("")),
  );
});

const kindOf = (head: string): "json" | "jsonl" => {
  const first = firstJsonObject(head);
  if (first === undefined) return "json";
  return Array.isArray(first["messages"]) ? "json" : "jsonl";
};

const candidates = (root: SourceRoot) =>
  walkFiles(root, (relativePath) => sessionFile.test(relativePath), { maxDepth: 3 });

const discover = Effect.fn("Gemini.discover")(function* (root: SourceRoot) {
  const files = yield* candidates(root);
  const descriptors: Array<SourceDescriptor> = [];
  for (const file of files) {
    const head = yield* readHead(file.absolutePath);
    if (head.trim() === "") continue;
    descriptors.push({ kind: kindOf(head), root, relativePath: file.relativePath });
  }
  return descriptors;
});

export const geminiSource: SourceProvider = { id: "gemini", roots, candidates, discover };
