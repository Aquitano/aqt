import { isDeepStrictEqual, promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";

import { MessagePart } from "@aqt/turnstash-core";
import { and, eq, inArray } from "drizzle-orm";
import { Array as Arr, Effect, Schema } from "effect";

import { Db } from "./db/client.ts";
import { type StoredPart, transcriptBlocks } from "./db/schema.ts";

// The stored form can borrow a span of search text or a tool's input (see message-parts).
const span = { at: Schema.Natural, length: Schema.Natural };
const thinking = {
  type: Schema.Literal("thinking"),
  redacted: Schema.optionalKey(Schema.Boolean),
};
const part = Schema.Union([
  MessagePart,
  Schema.Struct({ type: Schema.Literal("text"), ...span }),
  Schema.Struct({ type: Schema.Literal("text") }),
  Schema.Struct({ ...thinking, ...span }),
  Schema.Struct(thinking),
  Schema.Struct({ type: Schema.Literal("tool_call"), toolKey: Schema.String, name: Schema.String }),
]);
const Block = Schema.Struct({
  version: Schema.Literal(1),
  messages: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      body: Schema.NullOr(Schema.String),
      suffix: Schema.String,
      parts: Schema.Array(part),
    }),
  ),
  tools: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      input: Schema.Json,
      output: Schema.NullOr(Schema.String),
    }),
  ),
});
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Block), {
  onExcessProperty: "error",
});
const decompress = promisify(zstdDecompress);
const compress = promisify(zstdCompress);

export const unpackBlock = (data: Buffer) =>
  Effect.promise(() => decompress(data)).pipe(
    Effect.flatMap((bytes) => decode(bytes.toString("utf8"))),
    Effect.orDie,
  );

type Message = {
  readonly id: string;
  readonly parts: ReadonlyArray<StoredPart>;
  readonly body: string | null;
};
type Tool = (typeof Block.Type)["tools"][number];

export const packBlock = Effect.fn("Transcripts.packBlock")(function* (
  messages: ReadonlyArray<Message & { readonly suffix: string }>,
  tools: ReadonlyArray<Tool>,
) {
  const page = { version: 1, messages, tools };
  const data = yield* Effect.promise(() =>
    compress(JSON.stringify(page), {
      params: { [constants.ZSTD_c_compressionLevel]: 9 },
    }),
  );
  if (!isDeepStrictEqual(yield* unpackBlock(data), page))
    return yield* Effect.die("transcript block does not match the stored rows");
  return data;
});

type Reference = { readonly id: string; readonly block: number | null };

// Read the blocks and the rows that refer to them in the same snapshot. Tool results can point
// to calls well outside the displayed page. Don't inflate every intervening block.
const bodies = Effect.fn("Transcripts.bodies")(function* (
  conversationId: string,
  rows: ReadonlyArray<Reference>,
  kind: "messages" | "tools",
  deferOutput?: boolean,
) {
  const db = yield* Db;
  const wanted = new Map(
    rows.flatMap(({ id, block }) => (block === null ? [] : [[id, block] as const])),
  );
  const refs = [...new Set(wanted.values())];
  const messages = new Map<string, Message>();
  const tools = new Map<string, Tool & { readonly deferred: boolean }>();
  // A page of results can refer to calls in many other blocks. Limit live compressed data
  // and keep only the requested bodies after decompressing each block.
  for (const batch of Arr.chunksOf(refs, 4)) {
    const stored = yield* db
      .select()
      .from(transcriptBlocks)
      .where(
        and(
          eq(transcriptBlocks.conversationId, conversationId),
          inArray(transcriptBlocks.block, batch),
        ),
      );
    for (const { block, data } of stored) {
      const page = yield* unpackBlock(data);
      for (const { id, parts, body } of page.messages)
        if (wanted.get(id) === block) messages.set(id, { id, parts, body });
      for (const { id, input, output } of page.tools) {
        if (wanted.get(id) !== block) continue;
        const deferred =
          deferOutput === true && output !== null && Buffer.byteLength(output) > 4096;
        tools.set(id, { id, input, output: deferred ? null : output, deferred });
      }
    }
  }
  const items = kind === "messages" ? messages : tools;
  if (items.size !== wanted.size) return yield* Effect.die("missing transcript body");
  return { messages, tools };
});

export const readMessages = Effect.fn("Transcripts.readMessages")(function* <
  T extends Reference & {
    readonly parts: ReadonlyArray<StoredPart>;
    readonly body: string | null;
  },
>(id: string, rows: ReadonlyArray<T>) {
  const { messages } = yield* bodies(id, rows, "messages");
  return rows.map(({ block: _block, ...row }) => {
    const message = messages.get(row.id);
    return message ? { ...row, ...message } : row;
  });
});

export const readTools = Effect.fn("Transcripts.readTools")(function* <
  T extends Reference & {
    readonly input: Schema.Json;
    readonly output: string | null;
  },
>(id: string, rows: ReadonlyArray<T>, view?: string) {
  const compact = view === "summary" || view === "compact";
  const { tools } = yield* bodies(id, compact ? [] : rows, "tools", view === "transcript");
  return rows.map(({ block: _block, ...row }) => {
    const tool = tools.get(row.id);
    return tool ? { ...row, ...tool } : row;
  });
});
