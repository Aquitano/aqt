import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

import { BadRequest, NotFound } from "@aqt/turnstash-api";
import { omitInlineImages, referencesOf, sha256Hex } from "@aqt/turnstash-core";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";

import { deleteAgentImages } from "../src/agent-images.ts";
import { FileError, getBlob, moveBlobs, pushImage, shrinkImages } from "../src/blobs.ts";
import { ServerConfig } from "../src/config.ts";
import { deleteConversation } from "../src/conversations.ts";
import { Db } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";
import { linkImages } from "../src/ingest.ts";
import { sealConversation } from "../src/segments.ts";
import { workOnce } from "../src/worker.ts";
import {
  apiClient,
  dbTest,
  filesDir,
  ingest,
  machineA,
  machineB,
  rowCount,
  tables,
  wireRecord,
} from "./support.ts";

const { blobs, blobsToMove, conversations, messages, modelRequests, sourceRecords } = schema;

const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const frame = Buffer.alloc(8);
  frame.writeUInt32BE(data.length, 0);
  frame.writeUInt32BE(crc32(body), 4);
  return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
};
/** A PNG with the grain of a photo, which it keeps at more than a byte per pixel. */
const picture = (side: number, seed: number) => {
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 2, 0, 0, 0]);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  const pixels = Buffer.alloc(side * (side * 3 + 1));
  let state = seed;
  for (let at = 0; at < pixels.length; at += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const x = at % (side * 3 + 1);
    pixels[at] = x === 0 ? 0 : (x * 180) / (side * 3) + (state & 31);
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};

const sessions = [
  "aaaaaaaa-0000-4000-8000-000000000001",
  "aaaaaaaa-0000-4000-8000-000000000002",
] as const;
const imageBlock = (data: Buffer) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data: data.toString("base64") },
});
const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
const document = Buffer.from(`%PDF-1.7 ${"quarterly numbers ".repeat(100)}`);
const line = (session: string, uuid: string, content: ReadonlyArray<object>) =>
  JSON.stringify({
    type: "user",
    uuid,
    sessionId: session,
    timestamp: "2026-12-20T10:00:00.000Z",
    message: { role: "user", content },
  });
const recordOf = (session: string, content: ReadonlyArray<object>) =>
  wireRecord("claude", `root/jsonl/${session}.jsonl`, "0", line(session, session, content));

const fileOf = (sha256: string) => join(filesDir, sha256.slice(0, 2), sha256);

dbTest("an upload that does not match its digest leaves nothing behind", function* () {
  const image = picture(20, 1);
  const sha256 = sha256Hex(image);
  const record = recordOf(sessions[0], [imageBlock(image)]);
  yield* ingest([{ ...record, payload: omitInlineImages(record.payload) }]);
  expect(yield* pushImage(sha256, image.subarray(0, 400)).pipe(Effect.flip)).toBeInstanceOf(
    BadRequest,
  );
  expect(existsSync(fileOf(sha256))).toBe(false);
  expect(yield* getBlob(sha256).pipe(Effect.flip)).toBeInstanceOf(NotFound);
  yield* pushImage(sha256, image);
  expect(yield* getBlob(sha256.slice(0, 16))).toEqual(image);
});

dbTest("Postgres never holds the bytes of a file, however it arrives", function* () {
  const db = yield* Db;
  const [inline, pushed] = [picture(20, 1), picture(20, 2)];
  const attached = {
    type: "document",
    source: { type: "base64", data: document.toString("base64") },
  };
  const later = recordOf(sessions[1], [imageBlock(pushed)]);
  yield* ingest([
    recordOf(sessions[0], [imageBlock(inline), attached]),
    { ...later, payload: omitInlineImages(later.payload) },
  ]);
  yield* pushImage(sha256Hex(pushed), pushed);
  yield* workOnce();
  for (const data of [inline, pushed, document]) {
    expect(yield* getBlob(sha256Hex(data))).toEqual(data);
    const part = data.subarray(30, 60);
    for (const table of tables) {
      const [found] = yield* db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} AS t
          WHERE t::text LIKE ${`%${part.toString("hex")}%`} OR t::text LIKE ${`%${part.toString("base64")}%`}`,
        "objects",
      );
      expect({ table, found: found?.n }).toEqual({ table, found: 0 });
    }
  }
});

dbTest("files that Postgres still holds move out only when they arrive whole", function* () {
  const db = yield* Db;
  const [first, second, damaged] = [picture(20, 1), document, picture(20, 3)];
  yield* ingest([recordOf(sessions[0], [first, second, damaged].map(imageBlock))]);
  // As the migration leaves an archive of an older server.
  yield* db.update(blobs).set({ bytes: null, mediaType: null });
  yield* db.insert(blobsToMove).values([
    { sha256: sha256Hex(first), data: first },
    { sha256: sha256Hex(second), data: second },
    { sha256: sha256Hex(damaged), data: damaged.subarray(0, 100) },
  ]);

  // The folder cannot be written, then the server dies in the middle of a file.
  const config = yield* ServerConfig;
  const broken = { ...config, filesDir: fileOf(sha256Hex(first)) };
  expect(
    yield* moveBlobs().pipe(Effect.provideService(ServerConfig, broken), Effect.flip),
  ).toBeInstanceOf(FileError);
  expect(yield* rowCount(blobsToMove)).toBe(3);
  yield* Effect.promise(async () => {
    await writeFile(fileOf(sha256Hex(first)), first.subarray(0, 50));
    await rm(fileOf(sha256Hex(second)));
    await writeFile(`${fileOf(sha256Hex(second))}.tmp`, second.subarray(0, 50));
  });
  expect(yield* getBlob(sha256Hex(first))).toEqual(first);

  yield* moveBlobs();
  expect(yield* db.select({ sha256: blobsToMove.sha256 }).from(blobsToMove)).toEqual([
    { sha256: sha256Hex(damaged) },
  ]);
  for (const data of [first, second]) {
    expect(yield* Effect.promise(() => Bun.file(fileOf(sha256Hex(data))).bytes())).toEqual(
      new Uint8Array(data),
    );
    expect(yield* getBlob(sha256Hex(data))).toEqual(data);
  }
});

dbTest("deleting a session deletes the files that no other session names", function* () {
  const db = yield* Db;
  const [shared, own] = [picture(20, 1), picture(20, 2)];
  yield* ingest([
    recordOf(sessions[0], [imageBlock(shared), imageBlock(own)]),
    recordOf(sessions[1], [imageBlock(shared)]),
  ]);
  yield* workOnce();
  const remove = (session: string) =>
    Effect.gen(function* () {
      const [row] = yield* db
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.conversationKey, session));
      yield* deleteConversation(row!.id);
    });
  const kept = () => [shared, own].map((data) => existsSync(fileOf(sha256Hex(data))));
  yield* remove(sessions[0]);
  expect(kept()).toEqual([true, false]);
  yield* remove(sessions[1]);
  expect(kept()).toEqual([false, false]);
  expect(yield* rowCount(blobs)).toBe(0);
});

dbTest("stored images shrink on request, once", function* () {
  const db = yield* Db;
  const image = picture(300, 1);
  const sha256 = sha256Hex(image);
  yield* ingest([recordOf(sessions[0], [imageBlock(image)])]);
  expect(yield* getBlob(sha256)).toEqual(image);
  expect(yield* shrinkImages()).toMatchObject({ images: 1, before: image.length });
  const small = yield* getBlob(sha256);
  expect(small.length).toBeLessThan(image.length);
  expect(yield* db.select().from(blobs)).toEqual([
    { sha256, mediaType: "image/webp", bytes: small.length },
  ]);
  // A shrink that died between the file and its row.
  yield* db.update(blobs).set({ mediaType: "image/png", bytes: image.length });
  yield* shrinkImages();
  expect(yield* shrinkImages()).toMatchObject({ images: 0 });
  expect(yield* getBlob(sha256)).toEqual(small);
});

const allSent = /Images\s+all sent, as of/;

/** Runs the real agent on machines of its own against this server, and notes what it uploads. */
const machines = Effect.fn("test.machines")(function* (
  answer: (request: Request) => Response | undefined = () => undefined,
) {
  const api = yield* apiClient();
  const batches: Array<string> = [];
  const uploads: Array<number> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const refused = answer(request);
      if (refused) return refused;
      const body = await request.clone().arrayBuffer();
      if (request.method === "PUT") uploads.push(body.byteLength);
      else batches.push(Buffer.from(body).toString());
      return api.handler(request);
    },
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)));
  const homes = join(filesDir, "homes");
  const agent = join(import.meta.dir, "../../agent/src/main.ts");
  const machine = (name: string, machineId: string) => {
    const home = join(homes, name);
    const run = (...args: ReadonlyArray<string>) =>
      Effect.promise(async () => {
        const child = Bun.spawn([process.execPath, agent, ...args], {
          env: {
            HOME: home,
            USERPROFILE: home,
            APPDATA: home,
            LOCALAPPDATA: home,
            TEMP: home,
            TMPDIR: home,
            TURNSTASH_CONFIG_DIR: join(home, "config"),
            TURNSTASH_STATE_DIR: join(home, "state"),
            TURNSTASH_READ_TOKEN: "admin-secret",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (code !== 0) throw new Error(stderr);
        return stdout;
      });
    return {
      home,
      run,
      connect: run(
        "connect",
        "--server",
        server.url.origin,
        "--machine-id",
        machineId,
        "--token",
        `token-${name}`,
      ),
      write: (session: string, ...lines: ReadonlyArray<string>) =>
        Effect.promise(() =>
          Bun.write(join(home, `.claude/projects/p/${session}.jsonl`), `${lines.join("\n")}\n`),
        ),
    };
  };
  return { a: machine("a", machineA), b: machine("b", machineB), batches, uploads };
});

dbTest(
  "a sync sends each image once and whole, and knows it again by the digest of the original",
  function* () {
    const db = yield* Db;
    const config = yield* ServerConfig;
    const { a, b, batches, uploads } = yield* machines().pipe(
      Effect.provideService(ServerConfig, { ...config, imageSize: "small" }),
    );
    yield* ingest([]);
    yield* a.connect;
    yield* b.connect;
    const shared = picture(300, 1);
    // Together they are too large for one batch.
    const large = [picture(1800, 2), picture(1800, 3)];
    yield* a.write(
      sessions[0],
      line(sessions[0], "first", [imageBlock(shared)]),
      line(sessions[0], "second", large.map(imageBlock)),
    );
    expect(yield* a.run("sync")).toContain("Sent 3 images");
    expect(uploads.toSorted((x, y) => x - y)).toEqual(
      [shared, ...large].map((data) => data.length).toSorted((x, y) => x - y),
    );
    expect(yield* a.run("status")).toMatch(allSent);
    // The server keeps a small copy, under the digest of what the agent has.
    expect((yield* getBlob(sha256Hex(shared))).length).toBeLessThan(shared.length);

    yield* a.write(sessions[1], line(sessions[1], "third", [imageBlock(shared)]));
    yield* b.write(sessions[1], line(sessions[1], "fourth", [imageBlock(shared)]));
    expect(yield* a.run("sync")).toContain("Pushed 1 record");
    expect(yield* b.run("sync")).toContain("Pushed 1 record");
    expect(uploads).toHaveLength(3);
    for (const data of [shared, ...large])
      expect(batches.join()).not.toContain(data.toString("base64", 60, 120));

    yield* workOnce();
    const [session] = yield* db.select({ id: conversations.id }).from(conversations);
    const key = sha256Hex(shared).slice(0, 16);
    expect(yield* a.run("read", session!.id)).toContain(`[image ${key}]`);
    const file = (yield* b.run("image", key)).trim();
    expect(new Uint8Array(yield* Effect.promise(() => Bun.file(file).bytes()))).toEqual(
      new Uint8Array(yield* getBlob(key)),
    );
  },
  { timeout: 60_000 },
);

dbTest(
  "sessions synced without their images get them later, over a broken connection and an old server",
  function* () {
    const db = yield* Db;
    let server: "old" | "breaks" | "works" = "works";
    let put = 0;
    const { a, batches, uploads } = yield* machines((request) => {
      if (!request.url.includes("/ingest/images")) return undefined;
      if (server === "old") return new Response(null, { status: 404 });
      if (server === "breaks" && request.method === "PUT" && ++put === 2)
        return new Response(null, { status: 400 });
      return undefined;
    });
    yield* ingest([]);
    yield* a.connect;
    const images = [picture(20, 1), picture(20, 2), picture(20, 3)];
    yield* a.write(
      sessions[0],
      line(sessions[0], "first", images.slice(0, 2).map(imageBlock)),
      line(sessions[0], "second", [imageBlock(images[2]!)]),
      JSON.stringify({
        type: "assistant",
        uuid: "third",
        sessionId: sessions[0],
        timestamp: "2026-12-20T10:01:00.000Z",
        requestId: "request",
        message: {
          id: "message",
          role: "assistant",
          model: "claude-sonnet-4-5",
          content: [{ type: "text", text: "three pictures" }],
          usage: { input_tokens: 10, output_tokens: 20 },
        },
      }),
    );
    yield* a.run("sync");

    // What a server and an agent without this change leave: markers without a digest in a sealed session.
    yield* db.execute(
      sql`UPDATE source_records SET payload = regexp_replace(payload, ',"sha256":"[0-9a-f]{64}"', '', 'g')`,
    );
    yield* db.execute(sql`TRUNCATE record_blobs, blobs`);
    yield* workOnce();
    yield* db.update(sourceRecords).set({ ingestedAt: new Date(0) });
    expect(yield* sealConversation("claude", sessions[0], 1)).toBe(3);
    const usage = db.select().from(modelRequests);
    const before = (yield* usage).map((request) => ({ ...request, id: "" }));
    const state = new Database(join(a.home, "state/agent.db"));
    state.run("DELETE FROM meta WHERE key = 'reread_images'");
    state.close();
    batches.length = 0;
    uploads.length = 0;

    server = "old";
    expect(yield* a.run("sync")).toContain("the server is older than this agent");
    expect(yield* a.run("status")).toContain("3 images waiting to be sent");
    server = "breaks";
    yield* a.run("sync");
    expect(yield* a.run("status")).toContain("1 image not on the server");
    server = "works";
    yield* a.run("sync");
    expect(yield* a.run("status")).toMatch(allSent);
    expect(uploads).toHaveLength(3);
    expect(batches.filter((body) => body.includes('"batchId"'))).toEqual([]);

    yield* workOnce();
    for (const data of images) expect(yield* getBlob(sha256Hex(data))).toEqual(data);
    const [message] = yield* db
      .select({ parts: messages.parts })
      .from(messages)
      .where(and(eq(messages.role, "user"), eq(messages.messageKey, "first")));
    expect(message?.parts).toMatchObject(
      images.slice(0, 2).map((data) => ({ type: "image", sha256: sha256Hex(data) })),
    );
    expect((yield* usage).map((request) => ({ ...request, id: "" }))).toEqual(before);
  },
  { timeout: 60_000 },
);

dbTest(
  "status calls the images sent only when it has read every session and the server has them",
  function* () {
    let refuse = false;
    const { a, uploads } = yield* machines((request) =>
      refuse && request.url.includes("/ingest/images")
        ? new Response(null, { status: 404 })
        : undefined,
    );
    yield* ingest([]);
    yield* a.connect;
    yield* a.write(sessions[0], line(sessions[0], "first", [imageBlock(picture(20, 1))]));
    expect(yield* a.run("status")).toMatch(/Images\s+not checked yet/);
    yield* a.run("sync", "--provider", "claude");
    expect(yield* a.run("status")).toMatch(/Images\s+not checked yet/);
    yield* a.run("sync");
    expect(yield* a.run("status")).toMatch(allSent);

    // The state as an agent without images leaves it.
    const state = new Database(join(a.home, "state/agent.db"));
    state.run("DELETE FROM meta WHERE key LIKE '%images%'");
    state.close();
    expect(yield* a.run("status")).toMatch(/Images\s+not checked yet/);
    yield* a.run("sync");
    expect(yield* a.run("status")).toMatch(allSent);

    const rollout = join(
      a.home,
      ".codex/sessions/2026/12/20/rollout-2026-12-20T10-00-00-x.jsonl.zst",
    );
    yield* Effect.promise(() => Bun.write(rollout, "not compressed"));
    yield* a.run("sync");
    expect(yield* a.run("status")).toMatch(/Images\s+unknown: .*could not be read/);
    yield* Effect.promise(() => rm(rollout));

    refuse = true;
    yield* a.write(sessions[1], line(sessions[1], "second", [imageBlock(picture(20, 2))]));
    yield* a.run("sync");
    expect(yield* a.run("status")).toMatch(/Images\s+1 image waiting to be sent/);
    refuse = false;
    yield* Effect.promise(() => rm(join(a.home, `.claude/projects/p/${sessions[1]}.jsonl`)));
    yield* a.run("sync");
    const lost = yield* a.run("status");
    expect(lost).toMatch(/Images\s+1 image not on the server/);
    expect(lost).not.toContain("all sent");
    expect(uploads).toHaveLength(1);
  },
  { timeout: 60_000 },
);

dbTest(
  "a file of an unknown type and a document too large for a record are sent too",
  function* () {
    const db = yield* Db;
    const { a, uploads } = yield* machines();
    yield* ingest([]);
    yield* a.connect;
    const large = Buffer.concat([document, Buffer.alloc(7_000_000, document)]);
    const block = (type: string, media_type: string, data: Buffer) => ({
      type,
      source: { type: "base64", media_type, data: data.toString("base64") },
    });
    yield* a.write(
      sessions[0],
      line(sessions[0], "first", [block("image", "image/svg+xml", svg)]),
      line(sessions[0], "second", [block("document", "application/pdf", large)]),
    );
    expect(yield* a.run("sync")).toContain("Sent 2 images");
    expect(uploads).toHaveLength(2);
    expect(yield* a.run("status")).toMatch(allSent);
    for (const data of [svg, large]) expect(yield* getBlob(sha256Hex(data))).toEqual(data);
    expect(
      yield* db.select({ mediaType: blobs.mediaType }).from(blobs).orderBy(blobs.bytes),
    ).toEqual([{ mediaType: "application/octet-stream" }, { mediaType: "application/pdf" }]);
  },
  { timeout: 60_000 },
);

dbTest(
  "a server that lost its files asks for them again",
  function* () {
    const db = yield* Db;
    const { a, uploads } = yield* machines();
    yield* ingest([]);
    yield* a.connect;
    const images = [picture(20, 1), picture(20, 2)] as const;
    yield* a.write(sessions[0], line(sessions[0], "first", images.map(imageBlock)));
    yield* a.run("sync");
    // A database restored without its files. One image turns up again, the other only in the old session.
    for (const data of images) yield* Effect.promise(() => rm(fileOf(sha256Hex(data))));
    // Its last line has no line break, as some tools leave it.
    yield* Effect.promise(() =>
      Bun.write(
        join(a.home, `.claude/projects/p/${sessions[1]}.jsonl`),
        line(sessions[1], "second", [imageBlock(images[0])]),
      ),
    );
    expect(yield* a.run("sync")).toContain("Sent 1 image");
    // The deploy README: an agent without its state reads and offers everything again.
    for (const suffix of ["", "-wal", "-shm"])
      yield* Effect.promise(() => rm(join(a.home, `state/agent.db${suffix}`), { force: true }));
    expect(yield* a.run("sync")).toContain("Sent 1 image");
    expect(uploads).toHaveLength(4);
    for (const data of images) expect(yield* getBlob(sha256Hex(data))).toEqual(data);
    expect(yield* db.$count(sourceRecords)).toBe(2);

    // An older database that lacks the sessions too, which an agent offers again without their records.
    yield* db.execute(sql`TRUNCATE source_records, blobs CASCADE`);
    const state = new Database(join(a.home, "state/agent.db"));
    state.run("DELETE FROM meta WHERE key = 'reread_images'");
    state.close();
    yield* a.run("sync");
    expect(yield* a.run("status")).toContain("2 images not on the server");
    for (const suffix of ["", "-wal", "-shm"])
      yield* Effect.promise(() => rm(join(a.home, `state/agent.db${suffix}`), { force: true }));
    yield* a.run("sync");
    expect(yield* a.run("status")).toMatch(allSent);
    for (const data of images) expect(yield* getBlob(sha256Hex(data))).toEqual(data);
  },
  { timeout: 60_000 },
);

dbTest(
  "an image that fails to arrive does not keep the others from being sent",
  function* () {
    const [bad, good] = [picture(20, 1), picture(20, 2)];
    let status = 500;
    let refusals = 0;
    const { a, uploads } = yield* machines((request) => {
      if (request.method !== "PUT" || !request.url.endsWith(sha256Hex(bad)) || status === 200)
        return undefined;
      refusals += 1;
      return new Response(null, { status });
    });
    yield* ingest([]);
    yield* a.connect;
    const uses = ["one", "two", "three"].map((id) => line(sessions[0], id, [imageBlock(bad)]));
    yield* a.write(sessions[0], ...uses);
    yield* a.run("sync");
    yield* a.write(sessions[1], line(sessions[1], "second", [imageBlock(good)]));
    expect(yield* a.run("sync")).toContain("Could not send images");
    expect(uploads).toEqual([good.length]);
    expect(yield* a.run("status")).toContain("1 image waiting to be sent");
    status = 413;
    refusals = 0;
    yield* a.run("sync");
    expect(refusals).toBe(1);
    expect(yield* a.run("status")).toContain("1 image not on the server");
    status = 200;
    yield* a.run("sync");
    expect(yield* a.run("status")).toMatch(allSent);
  },
  { timeout: 60_000 },
);

const claudeLine = (type: "user" | "assistant", uuid: string, content: ReadonlyArray<object>) =>
  JSON.stringify({ ...JSON.parse(line(sessions[0], uuid, content)), type });
const claudeCall = (id: string, file_path: string) =>
  claudeLine("assistant", `call-${id}`, [
    { type: "tool_use", id, name: "Read", input: { file_path } },
  ]);
const claudeResult = (id: string, data: Buffer) =>
  claudeLine("user", `result-${id}`, [
    { type: "tool_result", tool_use_id: id, content: [imageBlock(data)] },
  ]);
const codexLine = (type: string, payload: Readonly<Record<string, unknown>>) =>
  JSON.stringify({ timestamp: "2026-12-20T10:00:00.000Z", type, payload });
const inputImage = (data: Buffer) => ({
  type: "input_image",
  image_url: `data:image/png;base64,${data.toString("base64")}`,
});
const codexSession = (given: Buffer, seen: Buffer) => {
  const said = { type: "message", role: "user", content: [inputImage(given)] };
  const output = { type: "custom_tool_call_output", call_id: "c", output: [inputImage(seen)] };
  return [
    codexLine("session_meta", { id: sessions[1], cwd: "/p" }),
    codexLine("response_item", said),
    codexLine("response_item", {
      type: "custom_tool_call",
      call_id: "c",
      name: "exec",
      input: "view",
    }),
    codexLine("response_item", output),
    codexLine("compacted", { message: "", replacement_history: [said, output] }),
  ];
};
const rollout = `.codex/sessions/2026/12/20/rollout-2026-12-20T10-00-00-${sessions[1]}.jsonl`;
const isStored = (data: Buffer) =>
  getBlob(sha256Hex(data)).pipe(
    Effect.as(true),
    Effect.catchTag("NotFound", () => Effect.succeed(false)),
  );

dbTest(
  "only images the user put in are uploaded, and the others leave a note",
  function* () {
    const db = yield* Db;
    const { a, uploads } = yield* machines();
    yield* ingest([]);
    yield* a.connect;
    const pasted = picture(20, 1);
    const attached = picture(20, 2);
    const opened = picture(20, 3);
    const given = picture(20, 4);
    const seen = picture(20, 5);
    const mentioned = picture(20, 6);
    const beside = picture(20, 7);
    const alone = picture(20, 8);
    yield* a.write(
      sessions[0],
      claudeLine("user", "prompt", [imageBlock(pasted), { type: "text", text: "see this" }]),
      JSON.stringify({
        type: "attachment",
        uuid: "mention",
        sessionId: sessions[0],
        timestamp: "2026-12-20T10:00:00.000Z",
        attachment: {
          type: "file",
          filename: "/p/shot.png",
          content: {
            type: "image",
            file: { base64: mentioned.toString("base64"), type: "image/png" },
          },
        },
      }),
      claudeLine("user", "answer", [
        { type: "tool_result", tool_use_id: "zero", content: "rejected" },
        imageBlock(beside),
      ]),
      JSON.stringify({
        ...JSON.parse(claudeLine("user", "alone", [])),
        message: { role: "user", content: `data:image/png;base64,${alone.toString("base64")}` },
      }),
      claudeCall("one", "C:\\Users\\x\\.t3\\userdata\\attachments\\photo.png"),
      claudeResult("one", attached),
      claudeCall("two", "/p/render.png"),
      claudeResult("two", opened),
    );
    yield* Effect.promise(() =>
      Bun.write(join(a.home, rollout), `${codexSession(given, seen).join("\n")}\n`),
    );
    expect(yield* a.run("sync")).toContain("Sent 6 images");
    expect(uploads).toHaveLength(6);
    expect(yield* a.run("status")).toMatch(allSent);
    for (const data of [pasted, attached, given, mentioned, beside, alone])
      expect(yield* isStored(data)).toBe(true);
    for (const data of [opened, seen]) expect(yield* isStored(data)).toBe(false);

    yield* workOnce();
    const [session] = yield* db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.provider, "claude"));
    const shown = yield* a.run("read", session!.id);
    expect(shown).toContain(`[image ${sha256Hex(pasted).slice(0, 16)}]`);
    expect(shown).toContain(`[image ${sha256Hex(mentioned).slice(0, 16)}]`);
    expect(shown).toContain("/p/render.png");
    expect(shown).toContain("[image, not stored]");
    expect(shown).not.toContain(sha256Hex(opened).slice(0, 16));
    // As after a restore without the files.
    yield* Effect.promise(() => rm(fileOf(sha256Hex(pasted))));
    expect(yield* a.run("read", session!.id)).not.toContain(sha256Hex(pasted).slice(0, 16));
  },
  { timeout: 60_000 },
);

dbTest(
  "the images of agents that an earlier version stored stay until they are deleted on request",
  function* () {
    const db = yield* Db;
    const remove = (preview: boolean, keepSample = false) =>
      deleteAgentImages({ preview, keepSample });
    const pasted = picture(20, 1);
    const opened = Array.from({ length: 60 }, (_, index) => picture(20, index + 2));
    const records = [
      claudeLine("user", "prompt", [imageBlock(pasted)]),
      ...opened.flatMap((data, index) => [
        claudeCall(`t${index}`, "/p/render.png"),
        claudeResult(`t${index}`, data),
      ]),
    ].map((text, index) =>
      wireRecord("claude", `root/jsonl/${sessions[0]}.jsonl`, String(index), text),
    );
    yield* ingest(records);
    yield* workOnce();
    yield* db.update(sourceRecords).set({ ingestedAt: new Date(0) });
    expect(yield* sealConversation("claude", sessions[0], 1)).toBe(records.length);
    expect(yield* remove(true)).toMatchObject({ images: 60, kept: 1 });
    expect(yield* isStored(opened[0]!)).toBe(true);

    const sampled = yield* remove(false, true);
    expect(sampled.kept).toBeGreaterThan(1);
    expect(sampled.kept).toBeLessThan(20);
    expect(yield* Effect.filter(opened, isStored)).toHaveLength(sampled.kept - 1);
    expect(yield* remove(false)).toMatchObject({ kept: 1 });
    expect(yield* isStored(pasted)).toBe(true);
  },
  { timeout: 60_000 },
);

dbTest("an upload that 0.14.0 left unfinished goes on with the user's images only", function* () {
  const config = yield* ServerConfig;
  const [pasted, opened] = [picture(20, 1), picture(20, 2)];
  const records = [
    claudeLine("user", "prompt", [imageBlock(pasted)]),
    claudeResult("one", opened),
  ].map((text, index) => {
    const record = wireRecord("claude", `root/jsonl/${sessions[0]}.jsonl`, String(index), text);
    return { ...record, payload: omitInlineImages(record.payload) };
  });
  yield* ingest(records).pipe(
    Effect.provideService(ServerConfig, { ...config, agentImages: "all" }),
  );
  const offered = records.map(({ provider, streamId, recordKey, contentHash, payload }) => ({
    provider,
    streamId,
    recordKey,
    contentHash,
    images: referencesOf(payload),
  }));
  expect(yield* linkImages(machineA, offered)).toEqual({
    missing: [sha256Hex(pasted)],
    unknown: [],
  });
});
