import { describe, expect, test } from "vite-plus/test";

import {
  axisLock,
  clampToPage,
  normalizeAngle,
  resizeFromCorner,
  snapAngle,
  snapMove,
  type Box,
} from "./geometry";

const box: Box = { x: 100, y: 200, w: 400, h: 300, rotation: 0 };
const bottomRight = { sx: 1, sy: 1 } as const;

/** Page position of a box corner, rotation included. */
function cornerOf({ x, y, w, h, rotation }: Box, sx: number, sy: number) {
  const angle = (rotation * Math.PI) / 180;
  const [dx, dy] = [(sx * w) / 2, (sy * h) / 2];
  return {
    x: x + w / 2 + dx * Math.cos(angle) - dy * Math.sin(angle),
    y: y + h / 2 + dx * Math.sin(angle) + dy * Math.cos(angle),
  };
}

describe("resizeFromCorner", () => {
  test("grabbing a corner of a rotated box does not move it", () => {
    const rotated = { ...box, rotation: 35 };
    const held = resizeFromCorner(rotated, bottomRight, cornerOf(rotated, 1, 1), "aspect");
    expect(held.x).toBeCloseTo(rotated.x);
    expect(held.y).toBeCloseTo(rotated.y);
    expect(held.w).toBeCloseTo(rotated.w);
    expect(held.h).toBeCloseTo(rotated.h);
  });

  test("the opposite corner stays put and a photo keeps its ratio", () => {
    const rotated = { ...box, rotation: 35 };
    const resized = resizeFromCorner(rotated, bottomRight, { x: 700, y: 800 }, "aspect");
    const [before, after] = [cornerOf(rotated, -1, -1), cornerOf(resized, -1, -1)];
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
    expect(resized.w).toBeGreaterThan(rotated.w);
    expect(resized.w / resized.h).toBeCloseTo(rotated.w / rotated.h);
  });

  test("dragging along one axis only still shrinks a photo", () => {
    const { w } = resizeFromCorner(box, bottomRight, { x: 380, y: 500 }, "aspect");
    expect(w).toBeLessThan(box.w - 20);
  });

  test("text changes its width only, down to the smallest box", () => {
    expect(resizeFromCorner(box, bottomRight, { x: 600, y: 900 }, "width")).toEqual({
      ...box,
      w: 500,
    });
    expect(resizeFromCorner(box, bottomRight, { x: 0, y: 0 }, "width").w).toBe(40);
  });
});

describe("moving", () => {
  test("a box snaps to the nearest page line and shows it", () => {
    const { box: snapped, guides } = snapMove({ ...box, x: 303, y: 130 }, 8);
    expect(snapped).toMatchObject({ x: 300, y: 130 });
    expect(guides).toEqual([{ axis: "x", at: 500 }]);
  });

  test("a tenth of a box always stays on the page", () => {
    expect(clampToPage({ ...box, x: -5000, y: 5000 })).toMatchObject({ x: -360, y: 970 });
  });

  test("shift keeps the longer axis", () => {
    expect(axisLock({ x: 10, y: -30 })).toEqual({ x: 0, y: -30 });
  });
});

test("rotation snaps to 15 degrees and stays within half a turn", () => {
  expect(snapAngle(52)).toBe(45);
  expect(normalizeAngle(190)).toBe(-170);
  expect(normalizeAngle(-540)).toBe(-180);
});
