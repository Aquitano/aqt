import { BadRequest, type BookmarkInput, type BookmarkView, NotFound } from "@aqt/turnstash-api";
import { and, desc, eq, lt, or, sql } from "drizzle-orm";
import { Effect } from "effect";

import { deleteById } from "./admin.ts";
import { restoreTranscript } from "./compact.ts";
import { lockConversations } from "./conversation-locks.ts";
import { Db, inTransaction } from "./db/client.ts";
import { bookmarks, conversations, conversationTurns, messages } from "./db/schema.ts";
import { messageContent, partTextOf } from "./message-parts.ts";
import { scrubText } from "./scrub.ts";

const bookmarkRows = (db: Db["Service"]) =>
  db
    .select({
      bookmark: bookmarks,
      conversationTitle: conversations.title,
      ...messageContent,
      messageKey: messages.messageKey,
      turnExcerpt: sql<
        string | null
      >`(select ${conversationTurns.userExcerpt} from ${conversationTurns} where ${conversationTurns.conversationId} = ${bookmarks.conversationId} and ${conversationTurns.turnIndex} = ${messages.turnIndex})`,
    })
    .from(bookmarks)
    .innerJoin(conversations, eq(conversations.id, bookmarks.conversationId))
    .leftJoin(
      messages,
      and(
        eq(messages.conversationId, bookmarks.conversationId),
        eq(messages.messageKey, bookmarks.messageKey),
      ),
    );

const view = (row: Effect.Success<ReturnType<typeof bookmarkRows>>[number]): BookmarkView => {
  const { kind, messageKey, ...bookmark } = row.bookmark;
  const textOf = partTextOf(row.body);
  return {
    ...bookmark,
    conversationTitle: row.conversationTitle,
    target: kind === "conversation" ? { kind } : { kind, messageKey },
    excerpt:
      kind === "turn"
        ? (row.turnExcerpt ?? "")
        : (row.parts ?? [])
            .flatMap((part) => (part.type === "text" ? [textOf(part)] : []))
            .join("\n")
            .slice(0, 240),
    available:
      kind === "conversation" || (kind === "turn" ? row.turnExcerpt : row.messageKey) !== null,
    createdAt: bookmark.createdAt.toISOString(),
    updatedAt: bookmark.updatedAt.toISOString(),
  };
};

const getBookmark = Effect.fn("Bookmarks.get")(function* (id: string) {
  const db = yield* Db;
  const [row] = yield* bookmarkRows(db).where(eq(bookmarks.id, id));
  if (row === undefined) return yield* new NotFound({ entity: "bookmark", id });
  return view(row);
});

export const listBookmarks = Effect.fn("Bookmarks.list")(function* (query: {
  readonly conversationId?: string;
  readonly cursor?: string;
  readonly limit?: number;
}) {
  const db = yield* Db;
  const [cursor] =
    query.cursor === undefined
      ? []
      : yield* db.select().from(bookmarks).where(eq(bookmarks.id, query.cursor));
  if (query.cursor !== undefined && cursor === undefined)
    return yield* new NotFound({ entity: "bookmark cursor", id: query.cursor });
  const limit = query.limit ?? 50;
  const rows = yield* bookmarkRows(db)
    .where(
      and(
        query.conversationId === undefined
          ? undefined
          : eq(bookmarks.conversationId, query.conversationId),
        cursor === undefined
          ? undefined
          : or(
              lt(bookmarks.createdAt, cursor.createdAt),
              and(eq(bookmarks.createdAt, cursor.createdAt), lt(bookmarks.id, cursor.id)),
            ),
      ),
    )
    .orderBy(desc(bookmarks.createdAt), desc(bookmarks.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map(view),
    nextCursor: rows.length > limit ? (page.at(-1)?.bookmark.id ?? null) : null,
  };
});

export const createBookmark = Effect.fn("Bookmarks.create")(function* (input: BookmarkInput) {
  const db = yield* Db;
  const [conversation] = yield* db
    .select()
    .from(conversations)
    .where(eq(conversations.id, input.conversationId));
  if (conversation === undefined)
    return yield* new NotFound({ entity: "conversation", id: input.conversationId });
  yield* lockConversations([conversation]);
  const current = yield* db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId));
  if (current.length === 0)
    return yield* new NotFound({ entity: "conversation", id: input.conversationId });
  const messageKey = input.target.kind === "conversation" ? "" : input.target.messageKey;
  if (input.target.kind !== "conversation") {
    const [message] = yield* db
      .select()
      .from(messages)
      .where(
        and(eq(messages.conversationId, input.conversationId), eq(messages.messageKey, messageKey)),
      );
    if (message === undefined) return yield* new NotFound({ entity: "message", id: messageKey });
    if (input.target.kind === "turn") {
      const [turn] = yield* db
        .select()
        .from(conversationTurns)
        .where(
          and(
            eq(conversationTurns.conversationId, input.conversationId),
            eq(conversationTurns.firstSeq, message.seq),
          ),
        );
      if (turn === undefined)
        return yield* new BadRequest({ message: "The turn anchor must be its first message." });
    }
  }
  // A new bookmark makes the whole transcript searchable again, including its snippet.
  yield* restoreTranscript(input.conversationId);
  const [row] = yield* db
    .insert(bookmarks)
    .values({
      conversationId: input.conversationId,
      kind: input.target.kind,
      messageKey,
      note: scrubText(input.note ?? ""),
    })
    .onConflictDoUpdate({
      target: [bookmarks.conversationId, bookmarks.kind, bookmarks.messageKey],
      set: { id: sql`${bookmarks.id}` },
    })
    .returning({ id: bookmarks.id });
  if (row === undefined) return yield* Effect.die("Bookmark insert returned no row");
  return yield* getBookmark(row.id);
}, inTransaction);

export const updateBookmark = Effect.fn("Bookmarks.update")(function* (id: string, note: string) {
  const db = yield* Db;
  const [row] = yield* db
    .update(bookmarks)
    .set({ note: scrubText(note), updatedAt: sql`now()` })
    .where(eq(bookmarks.id, id))
    .returning({ id: bookmarks.id });
  if (row === undefined) return yield* new NotFound({ entity: "bookmark", id });
  return yield* getBookmark(id);
});

export const deleteBookmark = (id: string) => deleteById(bookmarks, "bookmark", id);
