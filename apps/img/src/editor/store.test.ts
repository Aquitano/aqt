import { describe, expect, test } from "vite-plus/test";

import { caption, storeWith } from "./fixtures";
import { beginGesture } from "./history";

describe("the open spread", () => {
  test("view mode reaches the covers, edit mode stays on a spread", () => {
    const store = storeWith([], []);
    const { setCurrent, setMode } = store.getState();
    setCurrent(99);
    expect(store.getState().current).toBe(2);
    setMode("edit");
    expect(store.getState().current).toBe(1);
    setCurrent(-1);
    expect(store.getState().current).toBe(0);
  });

  test("undoing an insert leaves you on a spread that exists", () => {
    const store = storeWith([]);
    store.getState().setMode("edit");
    store.getState().insertSpread(0);
    expect(store.getState().current).toBe(1);
    store.temporal.getState().undo();
    expect(store.getState().spreads).toHaveLength(1);
    expect(store.getState().current).toBe(0);
  });
});

test("a z-order step passes the next element on the same page only", () => {
  const store = storeWith([caption("a"), caption("other", "right"), caption("b"), caption("c")]);
  const order = () => store.getState().spreads[0].elements.map((el) => el.id);
  const { reorderElement } = store.getState();

  reorderElement("s0", "a", "forward");
  expect(order()).toEqual(["other", "b", "a", "c"]);
  reorderElement("s0", "a", "front");
  expect(order()).toEqual(["other", "b", "c", "a"]);
  reorderElement("s0", "a", "forward");
  expect(order()).toEqual(["other", "b", "c", "a"]);
  reorderElement("s0", "a", "back");
  expect(order()).toEqual(["other", "a", "b", "c"]);
});

test("a gesture longer than the history is one undo step and keeps the steps before it", () => {
  const store = storeWith([caption("a")]);
  const x = () => store.getState().spreads[0].elements[0].x;
  const moveTo = (to: number) => store.getState().updateElement("s0", "a", { x: to });
  moveTo(5);

  const endGesture = beginGesture(store);
  for (let to = 10; to < 170; to += 1) moveTo(to);
  endGesture();
  expect(x()).toBe(169);

  store.temporal.getState().undo();
  expect(x()).toBe(5);
  store.temporal.getState().redo();
  expect(x()).toBe(169);
  store.temporal.getState().undo(2);
  expect(x()).toBe(250);
});
