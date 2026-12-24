import { env } from "@aqt/gallery-env/web";
import { useEffect } from "react";

import { type MuseumState, useMuseumStore } from "./store";

type VisitEvent = {
  entityKind: "exhibition";
  entityId: string;
  metric: "page_view" | "session_entered" | "inspect_open" | "tour_completed";
  artworkId?: string;
};

const ENDPOINT = `${env.VITE_SERVER_URL}/beacon/stats`;
/** Flush eagerly once a walkthrough has accrued this many events, so a long
 * session that never hides the tab still reports before it grows unbounded. */
const FLUSH_THRESHOLD = 12;

let queue: VisitEvent[] = [];

function flush() {
  if (queue.length === 0) return;
  // text/plain keeps the beacon a CORS-simple request (no preflight, which
  // sendBeacon cannot perform); the server parses the body as JSON regardless.
  const blob = new Blob([JSON.stringify({ events: queue })], { type: "text/plain" });
  queue = [];
  navigator.sendBeacon(ENDPOINT, blob);
}

/** Emit anonymous, aggregate-only visit events for a public walkthrough: a page
 * view on mount, the first session enter, each artwork inspect, and the tour
 * reaching its final work. Pass null for a visit that shouldn't count, such as
 * the owner's own. */
export function useVisitAnalytics(entityId: string | null) {
  useEffect(() => {
    if (!entityId) return;

    const track = (metric: VisitEvent["metric"], artworkId?: string) => {
      queue.push({ entityKind: "exhibition", entityId, metric, artworkId });
      if (queue.length >= FLUSH_THRESHOLD) flush();
    };

    track("page_view");

    // The tour exposes no explicit "finished" signal, so completion is counted
    // when the guided camera reaches the final work.
    let tourCompleted = false;
    const atTourEnd = ({ tour }: MuseumState) =>
      tour.active && tour.total > 0 && tour.index >= tour.total - 1;
    const unsubscribe = useMuseumStore.subscribe((state, prev) => {
      if (state.entered && !prev.entered) track("session_entered");
      if (state.inspectId && state.inspectId !== prev.inspectId) {
        track("inspect_open", state.inspectId);
      }
      if (!tourCompleted && atTourEnd(state)) track("tour_completed");
      tourCompleted = state.tour.active && (tourCompleted || atTourEnd(state));
    });

    const flushOnHide = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", flushOnHide);
    window.addEventListener("pagehide", flush);

    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", flushOnHide);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [entityId]);
}
