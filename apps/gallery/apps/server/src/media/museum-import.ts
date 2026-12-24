import { z } from "zod";

/**
 * One-call enriched import from public museum / knowledge APIs. Each source
 * is normalized to the artwork columns the gallery already stores — crucially
 * a `dimensions` string in "<h> × <w> cm" form, which the 3D layout engine
 * turns into a real-world canvas size instead of a guessed aspect ratio.
 *
 * Only the artwork *metadata* is fetched here, from a fixed allowlist of hosts
 * (so the agent never steers these requests). The image itself is handed to
 * the SSRF-guarded importMediaFromUrls downloader in upload.ts.
 */

export type MuseumSource = "met" | "artic" | "wikidata";

type NormalizedArtist = {
  name: string;
  nationality: string | null;
  birthYear: number | null;
  deathYear: number | null;
};

export type MuseumObject = {
  title: string;
  artistName: string | null;
  year: string | null;
  medium: string | null;
  dimensions: string | null;
  description: string | null;
  sourceUrl: string;
  /** Remote image to download, or null when the object has no usable image. */
  imageUrl: string | null;
  /** Acquisition/credit line, surfaced as a custom field. */
  credit: string | null;
  artist: NormalizedArtist | null;
};

const META_TIMEOUT_MS = 12_000;

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "aqt-gallery/1.0 (museum metadata import)",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(META_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`upstream returned HTTP ${res.status}`);
  return res.json();
}

/** Upstream fields are optional and loosely typed: anything but a non-blank
 * string counts as absent. */
const text = z.string().trim().min(1).nullable().catch(null);

/** Leading signed year in a date-ish string ("1840", "ca. 1450", "-100"). */
const leadingYear = text.transform((value) => {
  const match = value?.match(/-?\d{1,4}/);
  return match ? Number.parseInt(match[0], 10) : null;
});

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

const guessableTypes = [
  ["painting", /oil|canvas|tempera|acrylic|watercolou?r|gouache|fresco|panel|\bpaint/],
  ["photo", /photograph|gelatin silver|albumen|daguerreotype|chromogenic/],
  ["sculpture", /bronze|marble|terracotta|sculpt|\bcast\b|plaster|carv/],
  ["print", /\bprint|etching|engraving|lithograph|woodcut|screenprint|aquatint|drypoint/],
] as const;

/** Best-effort artwork type from a medium string; "other" when unsure so the
 * agent (or curator) can correct it. */
export function guessArtworkType(
  medium: string | null,
): "painting" | "photo" | "sculpture" | "print" | "other" {
  const m = (medium ?? "").toLowerCase();
  for (const [type, pattern] of guessableTypes) {
    if (pattern.test(m)) return type;
  }
  return "other";
}

const metSchema = z.object({
  title: text,
  artistDisplayName: text,
  artistNationality: text,
  artistBeginDate: leadingYear,
  artistEndDate: leadingYear,
  objectDate: text,
  medium: text,
  dimensions: text,
  primaryImage: text,
  primaryImageSmall: text,
  objectURL: text,
  creditLine: text,
  /** Set instead of the fields above when there is no such object. */
  message: text,
});

async function fetchMet(objectId: string): Promise<MuseumObject> {
  if (!/^\d+$/.test(objectId)) {
    throw new Error("Met objectId must be numeric (e.g. 436524)");
  }
  const { data } = metSchema.safeParse(
    await fetchJson(`https://collectionapi.metmuseum.org/public/collection/v1/objects/${objectId}`),
  );
  if (!data || data.message) throw new Error(`Met object ${objectId} not found`);
  const name = data.artistDisplayName;
  return {
    title: data.title ?? "Untitled",
    artistName: name,
    year: data.objectDate,
    medium: data.medium,
    dimensions: data.dimensions,
    description: null,
    sourceUrl: data.objectURL ?? `https://www.metmuseum.org/art/collection/search/${objectId}`,
    imageUrl: data.primaryImage ?? data.primaryImageSmall,
    credit: data.creditLine,
    artist: name
      ? {
          name,
          nationality: data.artistNationality,
          birthYear: data.artistBeginDate,
          deathYear: data.artistEndDate,
        }
      : null,
  };
}

const articSchema = z.object({
  data: z.object({
    title: text,
    artist_title: text,
    artist_display: text,
    date_display: text,
    medium_display: text,
    dimensions: text,
    image_id: text,
    description: text,
    credit_line: text,
  }),
  config: z.object({ iiif_url: text }).nullish(),
});
const ARTIC_FIELDS = Object.keys(articSchema.shape.data.shape).join(",");

/** Pull nationality + life dates out of ARTIC's free-text artist_display,
 * e.g. "Claude Monet\nFrench, 1840–1926". Conservative: only the clear
 * "<Nationality>, <YYYY>–<YYYY>" shape, else null. */
function parseArticArtist(name: string, display: string | null): NormalizedArtist {
  const line = display?.replace(/\s+/g, " ") ?? "";
  const years = line.match(/(\d{4})\s*[–-]\s*(\d{4})/);
  const nationality = line.match(/\b([A-Z][a-z]+)(?:,|\s+born|\s+\d{4})/);
  return {
    name,
    nationality: nationality?.[1] ?? null,
    birthYear: years?.[1] ? Number.parseInt(years[1], 10) : null,
    deathYear: years?.[2] ? Number.parseInt(years[2], 10) : null,
  };
}

async function fetchArtic(objectId: string): Promise<MuseumObject> {
  if (!/^\d+$/.test(objectId)) {
    throw new Error("Art Institute id must be numeric (e.g. 27992)");
  }
  const parsed = articSchema.safeParse(
    await fetchJson(`https://api.artic.edu/api/v1/artworks/${objectId}?fields=${ARTIC_FIELDS}`),
  );
  if (!parsed.success) throw new Error(`Art Institute object ${objectId} not found`);
  const { data, config } = parsed.data;
  const iiifBase = config?.iiif_url ?? "https://www.artic.edu/iiif/2";
  const name = data.artist_title;
  return {
    title: data.title ?? "Untitled",
    artistName: name,
    year: data.date_display,
    medium: data.medium_display,
    dimensions: data.dimensions,
    description: data.description && (stripHtml(data.description) || null),
    sourceUrl: `https://www.artic.edu/artworks/${objectId}`,
    // 1686px keeps wall textures crisp while staying well under the import cap.
    imageUrl: data.image_id && `${iiifBase}/${data.image_id}/full/1686,/0/default.jpg`,
    credit: data.credit_line,
    artist: name ? parseArticArtist(name, data.artist_display) : null,
  };
}

const labelsSchema = z.record(z.string(), z.object({ value: z.string() })).catch({});
const entitySchema = z.object({
  labels: labelsSchema,
  descriptions: labelsSchema,
  /** Values by property, e.g. P170 (creator); their shape depends on it. */
  claims: z
    .record(
      z.string(),
      z.array(
        z
          .object({ mainsnak: z.object({ datavalue: z.object({ value: z.unknown() }) }) })
          .transform((statement) => statement.mainsnak.datavalue.value)
          // "Unknown value" claims carry no datavalue.
          .catch(null),
      ),
    )
    .catch({}),
});
type WikidataEntity = z.infer<typeof entitySchema>;
const entitiesSchema = z.object({ entities: z.record(z.string(), entitySchema) });

const entityIdSchema = z.object({ id: z.string() }).transform((value) => value.id);

const CM_PER_UNIT: Record<string, number> = {
  Q174728: 1, // centimetre
  Q11573: 100, // metre
  Q174789: 0.1, // millimetre
  Q3710: 30.48, // foot
  Q218593: 2.54, // inch
};
const centimetresSchema = z
  .object({ amount: z.coerce.number(), unit: z.string() })
  .transform(
    ({ amount, unit }) => amount * (CM_PER_UNIT[unit.split("/").at(-1) ?? ""] ?? Number.NaN),
  )
  .pipe(z.number());

/** "+1889-00-00T00:00:00Z" / "-0500-…": keeps the sign, drops padding zeros. */
const timeYearSchema = z
  .object({ time: z.string().regex(/^[+-]\d+-/) })
  .transform((value) => Number.parseInt(value.time, 10));

/** The first value of a property, if it has the expected shape. */
function claim<T>(entity: WikidataEntity, property: string, schema: z.ZodType<T>): T | null {
  return schema.safeParse(entity.claims[property]?.[0]).data ?? null;
}

/** Labels and claims of entities the main one only names by id. */
async function fetchEntities(ids: string[]) {
  if (ids.length === 0) return {};
  const json = await fetchJson(
    `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${[...new Set(ids)].join("|")}&props=labels|claims&languages=en&format=json`,
  );
  return entitiesSchema.safeParse(json).data?.entities ?? {};
}

async function toArtist(creator: WikidataEntity | undefined): Promise<NormalizedArtist | null> {
  const name = creator?.labels.en?.value;
  if (!creator || !name) return null;
  const countryId = claim(creator, "P27", entityIdSchema);
  const countries = await fetchEntities(countryId ? [countryId] : []);
  return {
    name,
    nationality: (countryId && countries[countryId]?.labels.en?.value) || null,
    birthYear: claim(creator, "P569", timeYearSchema),
    deathYear: claim(creator, "P570", timeYearSchema),
  };
}

async function fetchWikidata(objectId: string): Promise<MuseumObject> {
  const qid = objectId.toUpperCase();
  if (!/^Q\d+$/.test(qid)) {
    throw new Error("Wikidata id must look like Q12418");
  }
  const json = await fetchJson(`https://www.wikidata.org/wiki/Special:EntityData/${qid}.json`);
  const entity = entitiesSchema.safeParse(json).data?.entities[qid];
  if (!entity) throw new Error(`Wikidata entity ${qid} not found`);

  const height = claim(entity, "P2048", centimetresSchema);
  const width = claim(entity, "P2049", centimetresSchema);
  const file = claim(entity, "P18", z.string());
  const creatorId = claim(entity, "P170", entityIdSchema);
  const materialIds = (entity.claims.P186 ?? []).flatMap(
    (value) => entityIdSchema.safeParse(value).data ?? [],
  );
  const refs = await fetchEntities([...(creatorId ? [creatorId] : []), ...materialIds]);
  const artist = await toArtist(creatorId ? refs[creatorId] : undefined);
  return {
    // Any label beats none, so a non-English entity still gets a title.
    title: (entity.labels.en ?? Object.values(entity.labels)[0])?.value ?? qid,
    artistName: artist?.name ?? null,
    year: claim(entity, "P571", timeYearSchema)?.toString() ?? null,
    medium: materialIds.flatMap((id) => refs[id]?.labels.en?.value ?? []).join(", ") || null,
    dimensions:
      height && width ? `${Number(height.toFixed(2))} × ${Number(width.toFixed(2))} cm` : null,
    description: entity.descriptions.en?.value ?? null,
    sourceUrl: `https://www.wikidata.org/wiki/${qid}`,
    imageUrl:
      file &&
      `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=1600`,
    credit: null,
    artist,
  };
}

/** Extract a { source, objectId } from a public object URL when the agent has
 * a link rather than ids. Returns null for an unrecognized host/shape. */
export function parseMuseumUrl(raw: string): { source: MuseumSource; objectId: string } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, "");
  if (host.endsWith("metmuseum.org")) {
    const m = url.pathname.match(/\/search\/(\d+)/) ?? url.pathname.match(/\/(\d+)\b/);
    return m?.[1] ? { source: "met", objectId: m[1] } : null;
  }
  if (host.endsWith("artic.edu")) {
    const m = url.pathname.match(/\/artworks\/(\d+)/);
    return m?.[1] ? { source: "artic", objectId: m[1] } : null;
  }
  if (host.endsWith("wikidata.org")) {
    const m = url.pathname.match(/(Q\d+)/i);
    return m?.[1] ? { source: "wikidata", objectId: m[1].toUpperCase() } : null;
  }
  return null;
}

export function fetchMuseumObject(source: MuseumSource, objectId: string): Promise<MuseumObject> {
  const id = objectId.trim();
  switch (source) {
    case "met":
      return fetchMet(id);
    case "artic":
      return fetchArtic(id);
    case "wikidata":
      return fetchWikidata(id);
  }
}
