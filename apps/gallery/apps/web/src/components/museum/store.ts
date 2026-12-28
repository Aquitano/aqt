import type { WorldLayout } from "@aqt/gallery-layout";
import { create } from "zustand";

/** Canvas element id the rig locks the pointer on and the chrome refocuses. */
export const CANVAS_ID = "museum-canvas";

export type InspectPhase = "idle" | "approaching" | "open" | "returning";

/** Imperative surface the player rig registers while mounted. The rig owns the
 * simulation (camera, walking, inspect glide, tour); the 2D chrome expresses
 * intent through these and reads the state the rig mirrors into the store. */
export type MuseumController = {
  beginWalk: () => void;
  pause: () => void;
  startTour: () => void;
  endTour: () => void;
  tourNext: () => void;
  tourPrev: () => void;
  tourTogglePause: () => void;
  openInspect: (artworkId: string) => void;
  /** `resumeWalk` re-grabs the pointer inside the closing click so desktop
   * lands back in walking instead of the paused overlay. */
  closeInspect: (resumeWalk: boolean) => void;
  teleport: (x: number, z: number) => void;
  /** Joystick deflection, each axis in −1..1; pushing up is −y. */
  setMove: (x: number, y: number) => void;
};

const initial = {
  controller: null as MuseumController | null,
  world: null as WorldLayout | null,
  /** Pointer lock active (desktop) or touch-walking engaged (mobile). */
  locked: false,
  /** The visitor has stepped in at least once (walk or tour). */
  entered: false,
  hoveredId: null as string | null,
  /** Which placement is hovered. An artwork may hang in more than one room, so
   * the id alone does not say which canvas the player is looking at. */
  hoveredIndex: null as number | null,
  inspectId: null as string | null,
  inspectIndex: null as number | null,
  inspectPhase: "idle" as InspectPhase,
  roomIndex: 0,
  /** Player position + heading for the minimap. */
  player: { x: 0, z: 0, angle: Math.PI },
  tour: { active: false, paused: false, index: 0, total: 0, artworkId: null as string | null },
};

export type MuseumState = typeof initial & {
  /** Coarse-pointer device: drives touch controls instead of PointerLock. A
   * property of the browser, so it outlives the gallery. */
  isTouch: boolean;
};

export const useMuseumStore = create<MuseumState>(() => ({ ...initial, isTouch: false }));

export function resetMuseum() {
  useMuseumStore.setState(initial);
}
