/**
 * Pure pre-publish validation for an exhibition. The 3D renderer degrades
 * silently: a hung work that is deleted or unpublished just vanishes, a
 * dimensionless work gets a guessed aspect ratio, an over-packed wall overlaps
 * its neighbours. This turns those into explicit findings the curator (or an
 * agent) can act on. Wall-capacity math reuses @aqt/gallery-layout so the
 * warnings match what the renderer does.
 */
import { analyzeWorld, parsePhysicalSize, type WallId } from "@aqt/gallery-layout";

export type LintLevel = "error" | "warning" | "info";

/** How far an image's aspect may drift from the catalogued dimensions before
 * it is reported. Museum scans routinely differ by a few percent (frame lips,
 * uneven panels); a preview crop or a framed photo is far outside this. */
const ASPECT_TOLERANCE = 1.15;

export type LintFinding = {
  level: LintLevel;
  /** Stable machine code so an agent can branch on the issue type. */
  code: string;
  message: string;
  roomId?: string;
  roomName?: string;
  artworkId?: string;
  artworkTitle?: string;
  wall?: WallId;
};

export type LintArtwork = {
  id: string;
  title: string;
  dimensions: string | null;
  story: string | null;
  artistId: string | null;
  artist: string | null;
  imageUrl: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  isPublished: boolean;
  deletedAt: Date | null;
  primaryAsset: { width: number | null; height: number | null } | null;
};

export type LintPlacement = {
  artwork: LintArtwork;
  wall: WallId | null;
  wallOffset: number | null;
  scale: number | null;
};

export type LintRoom = {
  id: string;
  name: string;
  layout: { width?: number; depth?: number; height?: number } | null;
  placements: LintPlacement[];
};

/** The renderer hangs live, published works only. A missing image still renders
 * as a placeholder, so it does not gate layout. */
function isRenderable({ artwork }: LintPlacement) {
  return artwork.isPublished && !artwork.deletedAt;
}

function pixelSize({ imageWidth, imageHeight, primaryAsset }: LintArtwork) {
  return {
    imageWidth: imageWidth ?? primaryAsset?.width ?? null,
    imageHeight: imageHeight ?? primaryAsset?.height ?? null,
  };
}

function lintPlacement(room: LintRoom, { artwork }: LintPlacement): LintFinding[] {
  const at = {
    roomId: room.id,
    roomName: room.name,
    artworkId: artwork.id,
    artworkTitle: artwork.title,
  };
  if (artwork.deletedAt) {
    return [
      {
        ...at,
        level: "error",
        code: "member_deleted",
        message: `"${artwork.title}" is deleted; it won't appear in the 3D room.`,
      },
    ];
  }
  if (!artwork.isPublished) {
    return [
      {
        ...at,
        level: "error",
        code: "member_unpublished",
        message: `"${artwork.title}" is not published; it won't appear in the 3D room.`,
      },
    ];
  }
  if (!artwork.imageUrl && !artwork.primaryAsset) {
    return [
      {
        ...at,
        level: "warning",
        code: "member_no_image",
        message: `"${artwork.title}" has no image; the wall shows an "image unavailable" placeholder.`,
      },
    ];
  }
  return [];
}

function lintDimensions(artwork: LintArtwork): LintFinding[] {
  if (!artwork.dimensions?.trim()) return [];
  const at = {
    level: "warning",
    artworkId: artwork.id,
    artworkTitle: artwork.title,
  } as const;
  const physical = parsePhysicalSize(artwork.dimensions);
  if (!physical) {
    return [
      {
        ...at,
        code: "dimensions_unparseable",
        message: `"${artwork.title}" dimensions "${artwork.dimensions}" have no "<h> × <w> cm" figure; the 3D size falls back to the image aspect.`,
      },
    ];
  }
  const { imageWidth, imageHeight } = pixelSize(artwork);
  if (!imageWidth || !imageHeight) return [];
  const ratio = imageWidth / imageHeight / (physical.width / physical.height);
  if (ratio <= ASPECT_TOLERANCE && ratio >= 1 / ASPECT_TOLERANCE) return [];
  return [
    {
      ...at,
      code: "aspect_mismatch",
      message: `"${artwork.title}" image is ${imageWidth}×${imageHeight} px but its dimensions "${artwork.dimensions}" describe a different shape; the image is probably a detail crop or includes the frame. The canvas keeps the image's shape and only its size is taken from the dimensions.`,
    },
  ];
}

/** Metadata many works may lack at once, reported as one count per gap. */
function lintGaps(artworks: LintArtwork[]): LintFinding[] {
  const gap = (
    level: LintLevel,
    code: string,
    isMissing: (artwork: LintArtwork) => boolean,
    consequence: string,
  ): LintFinding[] => {
    const count = artworks.filter(isMissing).length;
    if (count === 0) return [];
    const message = `${count} of ${artworks.length} displayable artworks have no ${consequence}`;
    return [{ level, code, message }];
  };
  return [
    ...gap(
      "warning",
      "missing_dimensions",
      (a) => !a.dimensions?.trim(),
      "real-world dimensions; their 3D size is approximated from the image aspect.",
    ),
    ...gap(
      "warning",
      "missing_story",
      (a) => !a.story?.trim(),
      "story; their inspect panel shows no narrative.",
    ),
    ...gap(
      "info",
      "missing_artist",
      (a) => !a.artistId && !a.artist?.trim(),
      "artist attribution (neither a linked artist nor a name).",
    ),
  ];
}

/** analyzeWorld runs the renderer's own floor plan, so door walls and shared
 * cell sizes are exactly what visitors get. Auto rooms split into wings instead
 * of overflowing, so only curated rooms can be flagged. */
function lintWalls(rooms: LintRoom[]): LintFinding[] {
  const analyses = analyzeWorld({
    rooms: rooms.map((room) => ({
      id: room.id,
      name: room.name,
      layout: room.layout,
      artworks: room.placements.map(({ artwork, ...hang }) => ({
        ...hang,
        ...pixelSize(artwork),
        id: artwork.id,
        dimensions: artwork.dimensions,
      })),
    })),
  });
  // A curated room never splits, so its analysis carries its own id and name.
  return analyses
    .filter((analysis) => analysis.curated)
    .flatMap(({ roomId, roomName, walls }) =>
      walls
        .filter((wall) => wall.overflow)
        .map(({ wall, count, required, available }): LintFinding => ({
          level: "warning",
          code: "wall_overflow",
          roomId,
          roomName,
          wall,
          message: `The ${wall} wall of "${roomName}" is over capacity: ${count} works need ~${required.toFixed(1)}m on a ~${available.toFixed(1)}m wall, so they will overlap. Spread them across more walls or enlarge the room.`,
        })),
    );
}

export function runLint(rooms: LintRoom[]) {
  const multiRoom = rooms.length !== 1;
  const visible = rooms.map((room) => ({
    ...room,
    placements: room.placements.filter(isRenderable),
  }));
  const hung = visible.filter((room) => room.placements.length > 0);
  const artworks = hung.flatMap((room) => room.placements.map((p) => p.artwork));

  const findings: LintFinding[] = rooms.flatMap((room) =>
    room.placements.flatMap((p) => lintPlacement(room, p)),
  );
  if (multiRoom) {
    for (const room of visible) {
      if (room.placements.length > 0) continue;
      findings.push({
        level: "warning",
        code: "empty_room",
        roomId: room.id,
        roomName: room.name,
        message: `Room "${room.name}" has no displayable artworks; it is skipped in the walk.`,
      });
    }
  }
  if (hung.length === 0) {
    findings.push({
      level: "error",
      code: "nothing_to_render",
      message: multiRoom
        ? "This museum has no displayable artworks in any room — visitors see bare walls."
        : "This gallery has no displayable artworks — visitors see bare walls.",
    });
  }
  findings.push(...artworks.flatMap(lintDimensions), ...lintGaps(artworks), ...lintWalls(hung));

  const countOf = (level: LintLevel) => findings.filter((f) => f.level === level).length;
  const errorCount = countOf("error");
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount: countOf("warning"),
    infoCount: countOf("info"),
    roomCount: rooms.length,
    artworkCount: new Set(artworks.map((a) => a.id)).size,
    findings,
  };
}
