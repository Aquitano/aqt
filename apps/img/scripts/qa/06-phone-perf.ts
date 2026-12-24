/** Phone layout for share + album, and a 12-photo drag/load performance smell. */
import {
  BASE,
  check,
  dragFromTo,
  enterEdit,
  openAlbum,
  pageGeom,
  probe,
  shot,
  signIn,
  summary,
  turnedIndex,
  uploadPhotos,
} from "./lib";

/** The page records its own long tasks while the drag runs. */
declare global {
  interface Window {
    qaLongTasks: number[];
  }
}

const { browser, ctx, page, p, id } = await openAlbum("qa_perf", "Perf");
const left = await enterEdit(page);

await uploadPhotos(
  page,
  ...Array.from({ length: 12 }, (_, i): [number, number, number] => [2000, 1500, i * 30]),
);
for (let i = 0; i < 12; i++) {
  await page.getByTestId("library-photo").nth(i).click();
  await page.waitForTimeout(180);
}
await page.keyboard.press("Escape");
await page.waitForTimeout(500);
const placed = (await pageGeom(page, "left")).length + (await pageGeom(page, "right")).length;
check(placed === 12, "twelve photos placed on one spread", `${placed}`);
await page.waitForTimeout(3000);
await shot(page, "50-twelve");

const el = left.locator("[data-element]").first();
const eb = (await el.boundingBox())!;
const cdp = await ctx.newCDPSession(page);
await cdp.send("Performance.enable");
const readFrames = async () => {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const m = Object.fromEntries(metrics.map((x) => [x.name, x.value]));
  return {
    layout: m.LayoutDuration ?? 0,
    recalc: m.RecalcStyleDuration ?? 0,
    script: m.ScriptDuration ?? 0,
  };
};
await page.evaluate(() => {
  window.qaLongTasks = [];
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) window.qaLongTasks.push(e.duration);
  }).observe({ entryTypes: ["longtask"] });
});
const m0 = await readFrames();
const t0 = Date.now();
await dragFromTo(
  page,
  { x: eb.x + eb.width / 2, y: eb.y + eb.height / 2 },
  { x: eb.x + 220, y: eb.y + 160 },
  { steps: 60 },
);
const dragMs = Date.now() - t0;
const m1 = await readFrames();
const longTasks = await page.evaluate(() => window.qaLongTasks);
const blocked = longTasks.reduce((a, b) => a + b, 0);
check(
  blocked < 300,
  "dragging with 12 photos on the spread stays responsive",
  `${longTasks.length} long tasks, ${blocked.toFixed(0)}ms blocked over a ${dragMs}ms drag; script +${((m1.script - m0.script) * 1000).toFixed(0)}ms layout +${((m1.layout - m0.layout) * 1000).toFixed(0)}ms`,
);

await page.waitForTimeout(3000);
const fresh = await ctx.newPage();
const t1 = Date.now();
await fresh.goto(`${BASE}/albums/${id}`, { waitUntil: "load" });
await fresh.locator("[data-sheet]").first().waitFor({ timeout: 20_000 });
const loadMs = Date.now() - t1;
check(loadMs < 2000, "the album loads in under 2s locally", `${loadMs}ms`);
await shot(fresh, "51-loaded");
await fresh.close();

await page
  .getByRole("button", { name: /^done$/i })
  .first()
  .click();
await page.waitForTimeout(400);
await page.getByRole("button", { name: "Share", exact: true }).click();
await page.getByRole("switch").click();
await page.getByTestId("share-url").waitFor({ timeout: 15_000 });
const url = await page.getByTestId("share-url").inputValue();

const phone = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
});
const small = await phone.newPage();
const sp = probe(small);
await small.goto(url);
await small.locator("[data-sheet]").first().waitFor({ timeout: 20_000 });
const box = await small.evaluate(() => {
  const b = document.querySelector("[data-sheet]")!.parentElement!.getBoundingClientRect();
  return { x: b.x, y: b.y, w: b.width, h: b.height };
});
check(
  box.w < 390 && Math.abs(box.w - box.h) < 4,
  "phone share view is a single square page",
  `${Math.round(box.w)}x${Math.round(box.h)}`,
);
await shot(small, "52-phone-share");

const t = await turnedIndex(small);
await dragFromTo(
  small,
  { x: box.x + box.w * 0.95, y: box.y + box.h / 2 },
  { x: box.x - box.w * 0.5, y: box.y + box.h / 2 },
  { steps: 20 },
);
await small.waitForTimeout(1200);
check(
  (await turnedIndex(small)) === t + 1,
  "phone share view turns by drag",
  `${t} -> ${await turnedIndex(small)}`,
);
await shot(small, "53-phone-turned");

await signIn(small, "qa_perf");
await small.goto(`${BASE}/albums/${id}`);
await small.waitForTimeout(1500);
const editVisible = await small
  .getByRole("button", { name: /^edit$/i })
  .isVisible()
  .catch(() => false);
check(!editVisible, "the phone album page hides the Edit toggle");
const shareVisible = await small
  .getByRole("button", { name: "Share", exact: true })
  .isVisible()
  .catch(() => false);
check(!shareVisible, "the phone album page hides sharing controls", `visible=${shareVisible}`);
await shot(small, "54-phone-album");

summary([p, sp]);
await browser.close();
