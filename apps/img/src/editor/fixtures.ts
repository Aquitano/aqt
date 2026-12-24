import type { TextElement } from "@/domain/element";
import type { Album, Spread } from "@/server/db/schema";

import { textElementFor } from "./place";
import { createEditorStore } from "./store";

export function caption(id: string, page: TextElement["page"] = "left"): TextElement {
  return { ...textElementFor(page), id };
}

/** An editor store over one spread per list of elements, with ids "s0", "s1" and so on. */
export function storeWith(...pages: TextElement[][]) {
  const album: Album = {
    id: "album",
    ownerId: "owner",
    title: "Summer",
    cover: { material: "linen", color: "navy" },
    shareSlug: null,
    createdAt: 0,
    updatedAt: 0,
  };
  const spreads = pages.map((elements, position): Spread => {
    return { id: `s${position}`, albumId: album.id, position, elements, updatedAt: 0 };
  });
  return createEditorStore(album, spreads);
}
