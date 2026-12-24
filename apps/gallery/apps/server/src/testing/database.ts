import { mock } from "bun:test";

import * as schema from "@aqt/gallery-db/schema/index";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

/** An in-process Postgres with every migration applied, installed in place of
 * the app's connection. */
export const db = drizzle(new PGlite(), { schema });

await migrate(db, {
  migrationsFolder: new URL("../../../../packages/db/src/migrations", import.meta.url).pathname,
});
await mock.module("@aqt/gallery-db", () => ({ db }));

const { createCallerFactory } = await import("../api/index");
const { appRouter } = await import("../api/routers/index");
const createCaller = createCallerFactory(appRouter);

/** The API as a signed-in user sees it, or as a visitor does without an id. */
export function callAs(userId?: string) {
  return createCaller({
    session: userId ? { user: { id: userId }, session: { id: "s", userId } } : null,
  });
}

/** Works by id, owned by `userId`, each unpublished until something hangs it. */
export async function addArtworks(userId: string, ...ids: string[]) {
  await db.insert(schema.artwork).values(ids.map((id) => ({ id, userId, title: id })));
}

export async function publishedArtworkIds() {
  const rows = await db.query.artwork.findMany({
    columns: { id: true },
    where: (artwork, { eq }) => eq(artwork.isPublished, true),
    orderBy: (artwork, { asc }) => asc(artwork.id),
  });
  return rows.map((row) => row.id);
}
