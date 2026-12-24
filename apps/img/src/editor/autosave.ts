import { rejectFailures } from "@/lib/server-error";
import type { Spread } from "@/server/db/schema";
import * as albumFns from "@/server/fns/albums";
import * as spreadFns from "@/server/fns/spreads";

import type { EditorStore } from "./store";

const DEBOUNCE_MS = 800;
const RETRY_MS = 5000;

/**
 * Persists store edits. Element changes are detected by reference and debounced
 * per spread; structural changes (insert, delete, reorder) go out immediately.
 * A failed save is retried until it lands or its spread is gone, and the status
 * is "saved" only while nothing is left to retry. Waiting saves are flushed when
 * the editor unmounts or the tab goes away, so navigating never drops an edit.
 * Returns an unsubscribe function.
 */
export function attachAutosave(store: EditorStore) {
  /** Spreads whose elements still have to be sent. */
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const failed = new Set<string>();
  /** The album's spreads as the server has them, or null after a failed structural save. */
  let savedIds: string[] | null = idsOf(store.getState().spreads);
  let structureTimer: ReturnType<typeof setTimeout> | undefined;
  // Structural saves rewrite every position of the album, so they must not
  // overlap: each one runs against the rows the previous one left behind.
  let structural: Promise<unknown> = Promise.resolve();
  let inFlight = 0;
  let attached = true;

  const report = () => {
    const settled = failed.size === 0 && savedIds !== null ? "saved" : "error";
    store.getState().setSaveStatus(inFlight > 0 ? "saving" : settled);
  };

  const run = (work: Promise<unknown>, onFailure: () => void) => {
    inFlight += 1;
    report();
    void work.catch(onFailure).then(() => {
      inFlight -= 1;
      report();
    });
  };

  const schedule = (spreadId: string, delay: number) => {
    clearTimeout(timers.get(spreadId));
    timers.set(
      spreadId,
      setTimeout(() => flush(spreadId), delay),
    );
  };

  /** Fires the request without awaiting it, so it survives a synchronous unmount. */
  const flush = (spreadId: string) => {
    clearTimeout(timers.get(spreadId));
    timers.delete(spreadId);
    failed.delete(spreadId);
    const spread = store.getState().spreads.find((s) => s.id === spreadId);
    if (!spread) {
      report();
      return;
    }
    const { elements } = spread;
    run(rejectFailures(spreadFns.saveElements({ data: { spreadId, elements } })), () => {
      // A newer edit is already waiting with its own timer.
      if (timers.has(spreadId)) return;
      failed.add(spreadId);
      if (attached) schedule(spreadId, RETRY_MS);
    });
  };

  const syncSpreads = async () => {
    const { album, spreads } = store.getState();
    const before = savedIds ?? (await fetchSpreadIds(album.id));
    savedIds = null;
    await saveStructure(album.id, before, spreads);
    savedIds = idsOf(spreads);
  };

  const saveSpreads = () => {
    clearTimeout(structureTimer);
    structural = structural.then(syncSpreads, syncSpreads);
    run(structural, () => {
      clearTimeout(structureTimer);
      if (attached) structureTimer = setTimeout(saveSpreads, RETRY_MS);
    });
  };

  const unsubscribe = store.subscribe((state, prev) => {
    if (state.spreads === prev.spreads) return;

    const prevById = new Map(prev.spreads.map((s) => [s.id, s]));
    for (const spread of state.spreads) {
      const before = prevById.get(spread.id);
      if (before && before.elements !== spread.elements) schedule(spread.id, DEBOUNCE_MS);
    }
    if (idsOf(state.spreads).join() !== idsOf(prev.spreads).join()) saveSpreads();
  });

  const flushAll = () => {
    for (const spreadId of [...timers.keys()]) flush(spreadId);
  };
  window.addEventListener("beforeunload", flushAll);

  return () => {
    attached = false;
    unsubscribe();
    window.removeEventListener("beforeunload", flushAll);
    clearTimeout(structureTimer);
    flushAll();
  };
}

function idsOf(spreads: Spread[]) {
  return spreads.map((s) => s.id);
}

/** A failed structural save may have landed in part, so its retry starts from what the server has. */
async function fetchSpreadIds(albumId: string) {
  const saved = await rejectFailures(albumFns.get({ data: { albumId } }));
  if (!saved) throw new Error("The album no longer exists");
  return idsOf(saved.spreads);
}

async function saveStructure(albumId: string, beforeIds: string[], spreads: Spread[]) {
  const orderedIds = idsOf(spreads);
  if (orderedIds.join() === beforeIds.join()) return;
  const before = new Set(beforeIds);
  const after = new Set(orderedIds);

  await Promise.all(
    beforeIds
      .filter((id) => !after.has(id))
      .map((spreadId) => rejectFailures(spreadFns.remove({ data: { spreadId } }))),
  );

  // Re-inserting carries the elements, so undoing a spread delete restores it whole.
  for (const [index, { id, elements }] of spreads.entries()) {
    if (before.has(id)) continue;
    await rejectFailures(
      spreadFns.insert({ data: { albumId, afterPosition: index - 1, id, elements } }),
    );
  }

  await rejectFailures(spreadFns.reorder({ data: { albumId, orderedIds } }));
}
