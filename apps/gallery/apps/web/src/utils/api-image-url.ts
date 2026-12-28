import { env } from "@aqt/gallery-env/web";

/** Archive queries return image paths relative to the API; public payloads are
 * already absolute. */
export function apiImageUrl(path: string | null | undefined) {
  return path?.startsWith("/") ? `${env.VITE_SERVER_URL}${path}` : (path ?? null);
}
