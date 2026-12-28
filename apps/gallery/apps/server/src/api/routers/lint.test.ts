import { describe, expect, test } from "bun:test";

import { type LintArtwork, type LintPlacement, type LintRoom, runLint } from "./lint";

function art(over: Partial<LintArtwork> = {}): LintArtwork {
  return {
    id: "a1",
    title: "A Work",
    dimensions: "50 × 50 cm",
    story: "A short story.",
    artistId: "artist-1",
    artist: "Someone",
    imageUrl: "https://example.org/a.jpg",
    imageWidth: 800,
    imageHeight: 800,
    isPublished: true,
    deletedAt: null,
    primaryAsset: null,
    ...over,
  };
}

/** Works hung on `wall`, or auto-placed without one. */
function hang(artworks: LintArtwork[], wall: LintPlacement["wall"] = null): LintPlacement[] {
  return artworks.map((artwork) => ({ artwork, wall, wallOffset: null, scale: null }));
}

function works(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => art({ id: `${prefix}${i}` }));
}

function room(name: string, placements: LintPlacement[], layout: LintRoom["layout"] = null) {
  return { id: name, name, layout, placements };
}

const TIGHT = { width: 13, depth: 12, height: 5 };

const has = (report: ReturnType<typeof runLint>, code: string) =>
  report.findings.some((f) => f.code === code);

describe("runLint", () => {
  test("a complete gallery passes clean", () => {
    expect(runLint([room("A", hang([art()]))])).toMatchObject({
      ok: true,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
    });
  });

  test.each([
    ["deleted", art({ deletedAt: new Date() }), "member_deleted"],
    ["unpublished", art({ isPublished: false }), "member_unpublished"],
  ])("a %s work blocks publishing and doesn't count as displayable", (_, artwork, code) => {
    const report = runLint([room("A", hang([artwork]))]);
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => f.code)).toEqual([code, "nothing_to_render"]);
  });

  test.each([
    [{ imageUrl: null }, "member_no_image"],
    [{ story: null }, "missing_story"],
    [{ dimensions: null }, "missing_dimensions"],
    [{ dimensions: "very large" }, "dimensions_unparseable"],
    [{ artistId: null, artist: null }, "missing_artist"],
    // The uploaded asset's pixels stand in when the artwork has no own size.
    [
      {
        dimensions: "207 × 319 cm",
        imageWidth: null,
        imageHeight: null,
        primaryAsset: { width: 1589, height: 1920 },
      },
      "aspect_mismatch",
    ],
  ])("%o is reported as %s without blocking", (over, code) => {
    const report = runLint([room("A", hang([art(over)]))]);
    expect(report.ok).toBe(true);
    expect(report.findings.map((f) => f.code)).toEqual([code]);
  });

  test("warns about an empty room only when there are others", () => {
    expect(has(runLint([room("A", hang([art()])), room("B", [])]), "empty_room")).toBe(true);
    expect(runLint([room("A", [])]).findings.map((f) => f.code)).toEqual(["nothing_to_render"]);
  });

  test("a museum with no displayable artworks uses the museum-wide message", () => {
    const report = runLint([room("A", []), room("B", hang([art({ deletedAt: new Date() })]))]);
    const finding = report.findings.find((f) => f.code === "nothing_to_render");
    expect(finding?.message).toContain("in any room");
  });

  test("counts an artwork hung in multiple rooms once", () => {
    const shared = hang([art()]);
    expect(runLint([room("A", shared), room("B", shared)]).artworkCount).toBe(1);
  });

  test("flags an over-packed curated wall", () => {
    const report = runLint([room("A", hang(works("a", 6), "east"), TIGHT)]);
    expect(report.findings.find((f) => f.code === "wall_overflow")?.wall).toBe("east");
  });

  test("a narrow curated end wall is not flagged against the wider building", () => {
    // Its 4 south-wall works need 10.4m and exceed A's own ~9.8m, but rooms fill
    // their grid cell, whose width comes from the wider sibling (~20.8m).
    const report = runLint([
      room("A", hang(works("a", 4), "south"), TIGHT),
      room("B", hang([art({ id: "b0" })], "east"), { ...TIGHT, width: 24 }),
    ]);
    expect(has(report, "wall_overflow")).toBe(false);
  });

  test("a curated middle-room end wall overflows including the door reserve", () => {
    // Three rooms stack in one column, so the middle one has a door in its south
    // and north walls. Its 4 north-wall works (10.4m) exceed the ~5.4m left.
    const report = runLint([
      room("A", hang(works("x", 1))),
      room("Middle", hang(works("a", 4), "north"), TIGHT),
      room("C", hang(works("y", 1))),
    ]);
    const finding = report.findings.find((f) => f.code === "wall_overflow");
    expect(finding).toMatchObject({ roomId: "Middle", wall: "north" });
  });
});
