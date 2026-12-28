import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

import * as albumFns from "@/server/fns/albums";
import * as spreadFns from "@/server/fns/spreads";

import { attachAutosave } from "./autosave";
import { caption, storeWith } from "./fixtures";

vi.mock("@/server/fns/albums", () => ({ get: vi.fn() }));
vi.mock("@/server/fns/spreads", () => ({
  insert: vi.fn(),
  remove: vi.fn(),
  reorder: vi.fn(),
  saveElements: vi.fn(),
}));

const saveElements = vi.mocked(spreadFns.saveElements);
const insert = vi.mocked(spreadFns.insert);
const reorder = vi.mocked(spreadFns.reorder);

function edit(store: ReturnType<typeof storeWith>, spreadId: string, text: string) {
  store.getState().updateElement(spreadId, `${spreadId}-text`, { text });
}

function twoSpreads() {
  return storeWith([caption("s0-text")], [caption("s1-text")]);
}

const savedTexts = () =>
  saveElements.mock.calls.map(([{ data }]) => [
    data.spreadId,
    data.elements.map((el) => el.kind === "text" && el.text),
  ]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

test("edits to a spread go out together after a pause", async () => {
  const store = twoSpreads();
  attachAutosave(store);
  edit(store, "s0", "one");
  await vi.advanceTimersByTimeAsync(500);
  edit(store, "s0", "two");
  await vi.advanceTimersByTimeAsync(500);
  expect(savedTexts()).toEqual([]);
  await vi.advanceTimersByTimeAsync(300);
  expect(savedTexts()).toEqual([["s0", ["two"]]]);
  expect(store.getState().saveStatus).toBe("saved");
});

test("a failed save stays unsaved while others succeed, and is retried", async () => {
  const store = twoSpreads();
  attachAutosave(store);
  saveElements.mockRejectedValueOnce(new Error("offline"));
  edit(store, "s0", "lost?");
  await vi.advanceTimersByTimeAsync(800);
  expect(store.getState().saveStatus).toBe("error");

  edit(store, "s1", "fine");
  await vi.advanceTimersByTimeAsync(800);
  expect(store.getState().saveStatus).toBe("error");

  await vi.advanceTimersByTimeAsync(5000);
  expect(savedTexts()).toEqual([
    ["s0", ["lost?"]],
    ["s1", ["fine"]],
    ["s0", ["lost?"]],
  ]);
  expect(store.getState().saveStatus).toBe("saved");
});

test("a failed save of a spread that was deleted since is dropped", async () => {
  const store = twoSpreads();
  attachAutosave(store);
  saveElements.mockRejectedValueOnce(new Error("offline"));
  edit(store, "s0", "gone");
  await vi.advanceTimersByTimeAsync(800);
  store.getState().removeSpread("s0");
  await vi.advanceTimersByTimeAsync(5000);
  expect(saveElements).toHaveBeenCalledTimes(1);
  expect(store.getState().saveStatus).toBe("saved");
});

test("leaving the editor sends what is still waiting", () => {
  const store = twoSpreads();
  const detach = attachAutosave(store);
  edit(store, "s1", "last words");
  detach();
  expect(savedTexts()).toEqual([["s1", ["last words"]]]);
});

test("undoing a spread delete inserts it again with its elements", async () => {
  const store = twoSpreads();
  attachAutosave(store);
  store.getState().removeSpread("s1");
  await vi.advanceTimersByTimeAsync(0);
  store.temporal.getState().undo();
  await vi.advanceTimersByTimeAsync(0);
  expect(insert).toHaveBeenCalledExactlyOnceWith({
    data: { albumId: "album", afterPosition: 0, id: "s1", elements: [caption("s1-text")] },
  });
});

test("structural saves wait for each other", async () => {
  const store = storeWith([]);
  attachAutosave(store);
  let finishFirst = () => {};
  reorder.mockReturnValueOnce(
    new Promise((resolve) => {
      finishFirst = () => resolve({ ok: true });
    }),
  );
  store.getState().insertSpread(0);
  await vi.advanceTimersByTimeAsync(0);
  store.getState().insertSpread(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(insert).toHaveBeenCalledTimes(1);
  finishFirst();
  await vi.advanceTimersByTimeAsync(0);
  expect(insert).toHaveBeenCalledTimes(2);
  expect(store.getState().saveStatus).toBe("saved");
});

test("a failed insert is retried from the spreads the server has", async () => {
  const store = storeWith([]);
  attachAutosave(store);
  insert.mockRejectedValueOnce(new Error("offline"));
  store.getState().insertSpread(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(store.getState().saveStatus).toBe("error");

  const { album, spreads } = store.getState();
  vi.mocked(albumFns.get).mockResolvedValueOnce({ album, spreads: [spreads[0]] });
  await vi.advanceTimersByTimeAsync(5000);
  expect(insert).toHaveBeenCalledTimes(2);
  expect(reorder).toHaveBeenLastCalledWith({
    data: { albumId: "album", orderedIds: spreads.map((s) => s.id) },
  });
  expect(store.getState().saveStatus).toBe("saved");
});
