import { router } from "../index";
import { apiTokensRouter } from "./api-tokens";
import { artistsRouter } from "./artists";
import { artworksRouter } from "./artworks";
import { exhibitionsRouter } from "./exhibitions";
import { journalRouter } from "./journal";
import { tagsRouter } from "./tags";

export const appRouter = router({
  artworks: artworksRouter,
  artists: artistsRouter,
  exhibitions: exhibitionsRouter,
  journal: journalRouter,
  tags: tagsRouter,
  apiTokens: apiTokensRouter,
});
export type AppRouter = typeof appRouter;
