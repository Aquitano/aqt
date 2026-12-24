import type { Theme } from "@aqt/gallery-db/schema/theme";
import sharp, { type OverlayOptions } from "sharp";

import { coverImage, servePublicImage, serveStoredImage } from "./public-image";
import type { MediaRows } from "./rows";
import type { MediaStore } from "./store";

/**
 * Renders the social-share (Open Graph / Twitter) card for a published
 * exhibition: a 1200x630 PNG composed from the entity's theme colour, its
 * cover artwork, and its name / tagline / counts. Composed once with sharp,
 * then cached exactly like the proxied public images beside it. The URL is
 * slug-stable, so the card is served with a modest max-age (not immutable): an
 * edit purges the cache (see delete-files.ts) on delete, unpublish, or cover
 * change, and crawlers/CDNs revalidate within the hour instead of pinning a
 * stale card for a year.
 *
 * Only published entities are served; there is no owner-preview path (a draft
 * has no shareable link yet), so an unpublished, personal or missing entity is
 * a 404 — mirroring the publish gate in public-image's `sourceFor`.
 */

const CARD_WIDTH = 1200;
const CARD_HEIGHT = 630;

const DEFAULT_BG = "#14110d";

/** The card's cache key, sharing the proxied-image prefix. The version is bumped
 * when the layout changes, and the id is sanitised so a crafted one can't escape
 * the prefix. */
export function ogCardKey(id: string): string {
  return `public-image-cache/exhibition-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}-og-v1.png`;
}

const KIND_LABEL: Record<string, string> = {
  exhibition: "Exhibition",
  artist_collection: "Artist collection",
  collection: "Collection",
  custom: "Collection",
};

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Owner-set theme colours are free-form strings; only pass a validated hex
 * through to sharp's canvas background so an odd value falls back instead of
 * throwing mid-compose. */
function bgColorFor(theme: Theme | null): string {
  const wall = theme?.wallColor;
  return wall && HEX_COLOR.test(wall) ? wall : DEFAULT_BG;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Greedy word-wrap for the entity name into at most two lines, ellipsising an
 * overflow. Character budgets are tuned to the 64px serif and the card's
 * left-padded text column — good enough for a preview card, not a typesetter. */
function wrapName(name: string): string[] {
  const maxPerLine = 20;
  const maxLines = 2;
  const words = name.trim().split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxPerLine || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  const remainingStart = lines.join(" ").length;
  if (remainingStart < name.trim().length && lines.length > 0) {
    const last = lines[lines.length - 1] ?? "";
    lines[lines.length - 1] = `${last.slice(0, maxPerLine - 1).trimEnd()}…`;
  }
  return lines.length > 0 ? lines : [name.trim()];
}

const KICKER = "#cbb87f";
const NAME_COLOR = "#f4efe3";
const COUNTS_COLOR = "#b7a989";

/** The gradient scrim + text block, as an SVG the caller composites over the
 * cover. Bottom-anchored to echo the lobby's cinematic panels. */
function buildOverlaySvg(kicker: string, nameLines: string[], counts: string) {
  const px = 80;
  const nameLineH = 74;
  const lastNameBaseline = 512;
  const topNameBaseline = lastNameBaseline - (nameLines.length - 1) * nameLineH;
  const kickerBaseline = topNameBaseline - 52;
  const countsBaseline = 578;

  const nameTspans = nameLines
    .map((line, i) => {
      const y = topNameBaseline + i * nameLineH;
      return `<text x="${px}" y="${y}" font-family="Georgia, 'Times New Roman', serif" font-size="64" font-weight="700" fill="${NAME_COLOR}">${escapeXml(line)}</text>`;
    })
    .join("");

  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}">
  <defs>
    <linearGradient id="scrim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0.3" stop-color="#0b0a09" stop-opacity="0"/>
      <stop offset="1" stop-color="#0b0a09" stop-opacity="0.94"/>
    </linearGradient>
  </defs>
  <rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#scrim)"/>
  <text x="${px}" y="${kickerBaseline}" font-family="Helvetica, Arial, sans-serif" font-size="24" letter-spacing="6" fill="${KICKER}">${escapeXml(kicker.toUpperCase())}</text>
  ${nameTspans}
  <text x="${px}" y="${countsBaseline}" font-family="Helvetica, Arial, sans-serif" font-size="22" letter-spacing="4" fill="${COUNTS_COLOR}">${escapeXml(counts.toUpperCase())}</text>
</svg>`);
}

async function composeCard(
  overlay: Buffer,
  background: string,
  coverBytes: Buffer | null,
): Promise<Buffer> {
  const composites: OverlayOptions[] = [];

  if (coverBytes) {
    try {
      const cover = await sharp(coverBytes)
        .resize(CARD_WIDTH, CARD_HEIGHT, {
          fit: "cover",
          position: "attention",
        })
        .toBuffer();
      composites.push({ input: cover, left: 0, top: 0 });
    } catch {
      // Undecodable cover — fall through to the themed background alone.
    }
  }
  composites.push({ input: overlay, left: 0, top: 0 });

  return sharp({
    create: {
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
      channels: 3,
      background,
    },
  })
    .composite(composites)
    .png()
    .toBuffer();
}

/** The card lives at a slug-stable URL whose contents change on any edit, so it
 * can't be immutable: a modest max-age keeps crawler/CDN traffic cheap while the
 * ETag makes each hourly revalidation a 304. Edits purge the cache, so the
 * next fetch after max-age expiry re-derives a fresh card. */
const OG_CARD_CACHE_CONTROL = "public, max-age=3600";

function pngResponse(png: Buffer, cacheControl: string): Response {
  return new Response(new Uint8Array(png), {
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function serveOgCard({
  store,
  rows,
  slug,
  ifNoneMatch,
  checkUpstreamBudget,
}: {
  store: MediaStore;
  rows: MediaRows;
  slug: string;
  ifNoneMatch?: string;
  checkUpstreamBudget?: () => { ok: boolean; retryAfterMs: number };
}): Promise<Response> {
  const e = await rows.exhibitionBySlug(slug);
  if (!e?.isPublished || e.kind === "personal") return new Response("Not found", { status: 404 });

  const key = ogCardKey(e.id);
  const serveCached = () =>
    serveStoredImage({
      store,
      key,
      contentType: "image/png",
      cacheControl: OG_CARD_CACHE_CONTROL,
      ifNoneMatch,
    });
  const cached = await serveCached();
  if (cached) return cached;

  const roomIds = await rows.roomIds(e.id);
  const artworkIds = await rows.placedArtworkIds(roomIds);
  const works = count(artworkIds.length, "artwork");
  const overlay = buildOverlaySvg(
    e.tagline?.trim() || KIND_LABEL[e.kind] || "Exhibition",
    wrapName(e.name),
    roomIds.length > 1 ? `${count(roomIds.length, "room")} · ${works}` : works,
  );

  // Through the public-image route, for its cache, SSRF guard and resize cap.
  const cover = coverImage(e, artworkIds[0]);
  const coverResponse =
    cover && (await servePublicImage({ store, rows, ...cover, checkUpstreamBudget }));
  const coverBytes = coverResponse?.ok ? Buffer.from(await coverResponse.arrayBuffer()) : null;
  const png = await composeCard(overlay, bgColorFor(e.theme), coverBytes);

  // A cover that exists but resolved to no bytes is a transient fetch failure.
  // Storing or pinning this card would keep it coverless until the next edit.
  if (cover && !coverBytes) return pngResponse(png, "no-store");

  await store.put(key, png, "image/png");
  // Read back so the first response carries the validator later ones will.
  return (await serveCached()) ?? pngResponse(png, OG_CARD_CACHE_CONTROL);
}
