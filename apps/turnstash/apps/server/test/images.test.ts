import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

import { BadRequest, NotFound } from "@aqt/turnstash-api";
import { omitInlineImages, sha256Hex } from "@aqt/turnstash-core";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";

import { FileError, getBlob, moveBlobs, pushImage, shrinkImages } from "../src/blobs.ts";
import { ServerConfig } from "../src/config.ts";
import { deleteConversation } from "../src/conversations.ts";
import { Db } from "../src/db/client.ts";
import * as schema from "../src/db/schema.ts";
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

dbTest("an upload that is not the image it claims to be leaves nothing behind", function* () {
  const image = picture(20, 1);
  const sha256 = sha256Hex(image);
  const record = recordOf(sessions[0], [imageBlock(image)]);
  yield* ingest([{ ...record, payload: omitInlineImages(record.payload) }]);
  const page = Buffer.from("<html><script>alert(1)</script></html>");
  for (const [name, data] of [
    [sha256, image.subarray(0, 400)],
    [sha256Hex(page), page],
  ] as const)
    expect(yield* pushImage(name, data).pipe(Effect.flip)).toBeInstanceOf(BadRequest);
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
    expect(yield* a.run("status")).toMatch(/Images\s+all sent/);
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
    expect(yield* a.run("status")).toContain("waiting to be sent");
    server = "works";
    yield* a.run("sync");
    expect(yield* a.run("status")).toMatch(/Images\s+all sent/);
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
