import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Shared SSRF-safe image fetching. Both the upload/import path and the
 * public-image serve cache reach arbitrary stored source URLs through the
 * server, so both must validate every hop against internal address ranges and
 * cap the buffered body. Kept in one place so the two paths can never drift.
 */

const MAX_REDIRECTS = 5;
const MAX_ATTEMPTS = 4;
const MAX_RETRY_DELAY_MS = 10_000;

/** Refused by policy, so retrying can't help. */
class BlockedUrlError extends Error {}

/**
 * Reject loopback, link-local (incl. the 169.254.169.254 cloud-metadata
 * endpoint), private, CGNAT, and reserved ranges so a server-side image fetch
 * can't be steered at internal infrastructure (SSRF). Defence-in-depth: a
 * resolve-then-fetch check still leaves a narrow DNS-rebinding window, but it
 * closes the practical vectors (literal IPs, internal DNS names, metadata IPs,
 * and redirect-to-internal hops).
 */
function isBlockedAddress(ip: string): boolean {
  if (ip.includes(".")) {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a = 0, b = 0] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local + cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast + reserved
    return false;
  }
  const v6 = (ip.toLowerCase().split("%")[0] ?? "").trim();
  if (v6 === "::" || v6 === "::1") return true;
  if (v6.startsWith("fe80")) return true; // link-local
  if (v6.startsWith("fc") || v6.startsWith("fd")) return true; // unique-local
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (mapped?.[1]) return isBlockedAddress(mapped[1]);
  return false;
}

/** http(s) only, and every IP the host resolves to must be public. */
async function assertFetchableUrl(raw: string): Promise<void> {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedUrlError(`Unsupported URL scheme: ${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, ""); // unwrap [ipv6]
  if (isIP(host)) {
    if (isBlockedAddress(host)) {
      throw new BlockedUrlError("URL resolves to a non-public address");
    }
    return;
  }
  const addresses = await lookup(host, { all: true });
  if (addresses.length === 0) throw new Error("Host did not resolve");
  for (const { address } of addresses) {
    if (isBlockedAddress(address)) {
      throw new BlockedUrlError("URL resolves to a non-public address");
    }
  }
}

/** One fetch attempt: validates the initial URL and every redirect hop against
 * SSRF before each request (redirects are followed manually so an internal
 * target can't be reached via a public-looking URL). */
async function fetchFollowingRedirects(initialUrl: string): Promise<Response> {
  let current = initialUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertFetchableUrl(current);
    const res = await fetch(current, {
      headers: { "User-Agent": "aqt-gallery/1.0 (image import)" },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return res;
      await res.body?.cancel();
      current = new URL(location, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("Too many redirects");
}

/** Parse a Retry-After header (delta-seconds or HTTP-date) into milliseconds. */
function retryAfterMs(res: Response): number | null {
  const header = res.headers.get("retry-after");
  if (!header) return null;
  const at = Number(header) * 1000 || Date.parse(header) - Date.now();
  return Number.isFinite(at) ? Math.max(0, at) : null;
}

/** Retries throttling, server errors and network failures with a backoff that
 * honours Retry-After; big hosts like Wikimedia routinely answer a burst with a
 * 429. A Retry-After longer than we'll wait returns the response as it is.
 * `slot` wraps each attempt but not the waits between them. */
async function fetchWithRetry(url: string, slot: Slot): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let wait = Math.min(MAX_RETRY_DELAY_MS, 500 * 2 ** attempt);
    try {
      const res = await slot(() => fetchFollowingRedirects(url));
      if ((res.status !== 429 && res.status < 500) || attempt === MAX_ATTEMPTS) return res;
      wait = retryAfterMs(res) ?? wait;
      if (wait > MAX_RETRY_DELAY_MS) return res;
      await res.body?.cancel();
    } catch (error) {
      if (error instanceof BlockedUrlError || attempt === MAX_ATTEMPTS) throw error;
    }
    await Bun.sleep(wait);
  }
}

type Slot = <T>(work: () => Promise<T>) => Promise<T>;

export type FetchedImage =
  | { ok: true; bytes: Buffer; contentType: string }
  | { ok: false; reason: "unavailable"; status?: number }
  | { ok: false; reason: "too-large" };

/** Download an image from an arbitrary URL, buffering at most `maxBytes`. */
export async function fetchImage(
  url: string,
  maxBytes: number,
  slot: Slot = (work) => work(),
): Promise<FetchedImage> {
  try {
    const res = await fetchWithRetry(url, slot);
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, reason: "unavailable", status: res.status };
    }
    const contentType = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    const bytes = await readBodyCapped(res, maxBytes);
    return bytes ? { ok: true, bytes, contentType } : { ok: false, reason: "too-large" };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

/** Buffers the body while enforcing the size cap up front (Content-Length) and
 * per-chunk, so a length-lying response can't be fully buffered before the
 * cap is enforced. Null if exceeded. */
async function readBodyCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = res.headers.get("content-length");
  if (declared && Number(declared) > maxBytes) {
    await res.body?.cancel();
    return null;
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.byteLength > maxBytes ? null : bytes;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let read = await reader.read();
  while (!read.done) {
    total += read.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(Buffer.from(read.value));
    read = await reader.read();
  }
  return Buffer.concat(chunks);
}
