import { describe, expect, test } from "vite-plus/test";

import { type ImportItem, MAX_QUEUE, runImport, stage } from "./import-queue";

const file = (name: string) => new File(["x"], name, { type: "image/png" });

/** Runs an import against a server that rejects any request naming a `bad` item. */
async function run(sources: (File | string)[], bad: string[] = [], abortAfter = Infinity) {
  const items = stage([], sources);
  const status = new Map<string, ImportItem["status"]>();
  const requests: string[][] = [];
  const controller = new AbortController();
  const result = await runImport({
    items,
    update: (id, patch) => status.set(id, patch.status),
    signal: controller.signal,
    send: async (group) => {
      const titles = group.map((item) => item.title);
      requests.push(titles);
      if (requests.length >= abortAfter) controller.abort();
      if (controller.signal.aborted || titles.some((title) => bad.includes(title))) {
        throw new Error("nope");
      }
      return titles;
    },
  });
  return { ...result, requests, statuses: items.map((item) => status.get(item.id) ?? "ready") };
}

describe("stage", () => {
  test("skips what is queued already, titles the rest and stops at the cap", () => {
    const queue = stage([], [file("Water_Lilies.png"), "https://example.org/a/The%20Kiss.jpg"]);
    expect(queue.map((item) => item.title)).toEqual(["Water Lilies", "The Kiss"]);
    expect(stage(queue, [file("Water_Lilies.png"), file("b.png"), file("b.png")])).toHaveLength(1);
    const many = Array.from({ length: MAX_QUEUE + 5 }, (_, i) => `https://example.org/${i}.jpg`);
    expect(stage(queue, many)).toHaveLength(MAX_QUEUE - queue.length);
  });
});

describe("runImport", () => {
  test("a failed batch is retried file by file, so only the bad file fails", async () => {
    const result = await run([file("a.png"), file("b.png"), file("c.png")], ["b"]);
    expect(result.requests).toEqual([["a", "b", "c"], ["a"], ["b"], ["c"]]);
    expect(result.importedArtworkIds).toEqual(["a", "c"]);
    expect(result.failed).toBe(1);
    expect(result.statuses).toEqual(["done", "error", "done"]);
  });

  test("a dead link fails alone", async () => {
    const result = await run(["https://x.org/a.png", "https://x.org/b.png"], ["a"]);
    expect(result.importedArtworkIds).toEqual(["b"]);
    expect(result.statuses).toEqual(["error", "done"]);
  });

  test("stopping keeps unfinished items ready and starts no more", async () => {
    const files = Array.from({ length: 60 }, (_, i) => file(`${i}.png`));
    const result = await run(files, [], 2);
    expect(result.requests).toHaveLength(2);
    expect(result.importedArtworkIds).toHaveLength(25);
    expect(result.failed).toBe(0);
    expect(result.statuses.filter((status) => status === "ready")).toHaveLength(35);
  });
});
