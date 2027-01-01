import { expect } from "bun:test";

import { omitInlineImages, referencesOf, sha256Hex, type WireRecord } from "@aqt/turnstash-core";
import { claudeNormalizer } from "@aqt/turnstash-providers";
import { isNotNull, sql } from "drizzle-orm";
import { Deferred, Effect, Fiber } from "effect";

import { deleteAgentImages } from "../src/agent-images.ts";
import { deleteUnlinkedBlobs, lockBlobs, pushImage } from "../src/blobs.ts";
import { Db, inTransaction } from "../src/db/client.ts";
import { blobs } from "../src/db/schema.ts";
import { linkImages } from "../src/ingest.ts";
import { reprocessArchive } from "../src/reprocess.ts";
import { dbTest, edited, ingest, machineA, machineB, wireRecord } from "./support.ts";

/** Numbers that are the same for the same seed. */
const random = (seed: number) => {
  let state = seed;
  const below = (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const shuffle = <A>(items: ReadonlyArray<A>) =>
    items
      .map((item) => [below(1_000_000), item] as const)
      .toSorted(([a], [b]) => a - b)
      .map(([, item]) => item);
  return { below, shuffle };
};

const picture = (name: string) =>
  Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(name)]);
const uri = (data: Buffer) => `data:image/png;base64,${data.toString("base64")}`;
const block = (data: Buffer) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data: data.toString("base64") },
});
const sessionOf = (index: number) => `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, "0")}`;

const claudeStream = (index: number, lines: ReadonlyArray<readonly [string, object]>) =>
  lines.map(([type, message], line) =>
    wireRecord(
      "claude",
      `root/jsonl/projects/p/${sessionOf(index)}.jsonl`,
      String(line * 100),
      JSON.stringify({ type, uuid: `${index}-${line}`, sessionId: sessionOf(index), message }),
    ),
  );
const codexStream = (index: number, lines: ReadonlyArray<readonly [string, object]>) =>
  lines.map(([type, payload], line) =>
    wireRecord(
      "codex",
      `root/jsonl/sessions/rollout-x-${sessionOf(index)}.jsonl`,
      String(line * 100),
      JSON.stringify({ type, payload }),
    ),
  );

const attachments = String.raw`C:\Users\x\.t3\userdata\attachments\photo.png`;
const claudeView = (id: string, path: string, data: Buffer) =>
  [
    [
      "assistant",
      { content: [{ type: "tool_use", id, name: "Read", input: { file_path: path } }] },
    ],
    ["user", { content: [{ type: "tool_result", tool_use_id: id, content: [block(data)] }] }],
  ] as const;
const codexView = (call_id: string, path: string, data: Buffer) => {
  const call = {
    type: "function_call",
    name: "view_image",
    arguments: JSON.stringify({ path }),
    call_id,
  };
  const image = { type: "input_image", image_url: uri(data) };
  return [call, { type: "function_call_output", call_id, output: [image] }] as const;
};

const withoutBytes = (record: WireRecord) => ({
  ...record,
  payload: omitInlineImages(record.payload),
});

/** Offers the images of records as an agent does, and sends those the server asks for. */
const offer = Effect.fn("test.offer")(function* (
  records: ReadonlyArray<WireRecord>,
  files: ReadonlyMap<string, Buffer>,
  meanwhile: Effect.Effect<
    unknown,
    unknown,
    Effect.Services<ReturnType<typeof reprocessArchive>>
  > = Effect.void,
) {
  const { missing } = yield* linkImages(
    machineA,
    records.map(withoutBytes).map(({ payload, ...record }) => ({
      ...record,
      images: referencesOf(payload),
    })),
  );
  yield* meanwhile;
  for (const sha256 of missing) yield* pushImage(sha256, files.get(sha256)!);
  return missing;
});

const storedImages = Effect.gen(function* () {
  const db = yield* Db;
  const rows = yield* db.select({ sha256: blobs.sha256 }).from(blobs).where(isNotNull(blobs.bytes));
  return rows.map(({ sha256 }) => sha256).toSorted();
});
const digests = (images: ReadonlyArray<Buffer>) => images.map((data) => sha256Hex(data)).toSorted();

dbTest("the order in which batches arrive never decides whose image it is", function* () {
  for (let seed = 1; seed <= 12; seed += 1) {
    const { below, shuffle } = random(seed);
    const user: Array<Buffer> = [];
    const agent: Array<Buffer> = [];
    const put = (list: Array<Buffer>, kind: string) => {
      const data = picture(`${seed} ${kind} ${list.length}`);
      list.push(data);
      return data;
    };
    const claude = claudeStream(
      seed * 2,
      shuffle(
        Array.from({ length: 2 + below(3) }, (_, index) => [
          [["user", { content: [block(put(user, "pasted"))] }]] as const,
          claudeView(`attached-${index}`, attachments, put(user, "attached")),
          claudeView(`seen-${index}`, "/p/render.png", put(agent, "seen")),
        ]).flat(),
      ).flat(),
    );
    const views = shuffle([
      codexView("attached", attachments, put(user, "attached")),
      codexView("seen", "/p/render.png", put(agent, "seen")),
    ]).flat();
    const codex = codexStream(seed * 2 + 1, [
      ...views.map((item) => ["response_item", item] as const),
      ["compacted", { replacement_history: views }],
    ]);
    const records = [...claude, ...codex];
    const batches: Array<ReadonlyArray<WireRecord>> = [];
    for (let at = 0; at < records.length;) {
      const size = 1 + below(4);
      batches.push(records.slice(at, at + size).map(withoutBytes));
      at += size;
    }
    for (const batch of shuffle(batches)) {
      yield* ingest(batch);
      // Another machine syncs at the same time.
      yield* ingest(
        Array.from({ length: below(80) }, (_, line) =>
          wireRecord("claude", `other/${seed}/${batch[0]!.recordKey}`, String(line), "{}"),
        ),
        machineB,
      );
    }
    const files = new Map([...user, ...agent].map((data) => [sha256Hex(data), data]));
    const asked = yield* offer(shuffle(records), files);
    expect({ seed, asked: asked.toSorted() }).toEqual({ seed, asked: digests(user) });
    expect(yield* offer(records, files)).toEqual([]);
  }
  const before = yield* storedImages;
  expect(yield* deleteAgentImages({ preview: false, keepSample: false })).toMatchObject({
    images: 0,
  });
  expect(yield* storedImages).toEqual(before);
});

let trim = claudeNormalizer.trim;
dbTest(
  "an image that arrives after its session was rewritten stays",
  function* () {
    const image = picture("pasted");
    const files = new Map([[sha256Hex(image), image]]);
    const records = claudeStream(1, [["user", { content: [block(image)] }]]);
    yield* ingest(records.map(withoutBytes));
    // A newer version stores records in a smaller form.
    trim = (_, payload) => payload.replace(/"uuid":"[^"]*",/, "");
    yield* offer(records, files, reprocessArchive());
    yield* deleteUnlinkedBlobs();
    expect(yield* storedImages).toEqual(digests([image]));
  },
  { overrides: { claude: { ...claudeNormalizer, trim: (...args) => trim?.(...args) ?? args[1] } } },
);

dbTest("a record that is replaced during the cleanup keeps its image", function* () {
  const db = yield* Db;
  const image = picture("first seen, then pasted");
  const sha256 = sha256Hex(image);
  const [, seen] = claudeStream(1, claudeView("one", "/p/render.png", image));
  const [pasted] = claudeStream(1, [["user", { content: [block(image)] }]]);
  yield* ingest([seen!]);
  const waiting = (count: number) =>
    db
      .execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        "objects",
      )
      .pipe(Effect.repeat({ until: ([row]) => (row?.n ?? 0) >= count }));
  const locked = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  yield* lockBlobs([sha256]).pipe(
    Effect.andThen(Deferred.succeed(locked, undefined)),
    Effect.andThen(Deferred.await(release)),
    inTransaction,
    Effect.forkScoped,
  );
  yield* Deferred.await(locked);
  const cleanup = yield* Effect.forkScoped(
    deleteAgentImages({ preview: false, keepSample: false }),
  );
  yield* waiting(1);
  const sync = yield* Effect.forkScoped(ingest([edited(seen!, pasted!.payload)]));
  yield* waiting(2);
  yield* Deferred.succeed(release, undefined);
  yield* Fiber.join(cleanup);
  yield* Fiber.join(sync);
  yield* offer([edited(seen!, pasted!.payload)], new Map([[sha256, image]]));
  yield* deleteUnlinkedBlobs();
  expect(yield* storedImages).toEqual([sha256]);
});
