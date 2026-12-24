import { useSyncExternalStore } from "react";

import { messageRef, type Attachment, type SearchParams } from "@/lib/api";
import type { LibraryFilters } from "@/lib/library-api";

export const VIEWS = [
  "library",
  "activity",
  "collections",
  "search",
  "browse",
  "contacts",
  "attachments",
  "media-files",
  "imports",
  "stats",
] as const;
export type View = (typeof VIEWS)[number];
export const isView = (value: string): value is View => VIEWS.some((view) => view === value);

// A record's URL parameter is its kind.
const RECORD_KINDS = ["item", "collection", "page", "message", "contact"] as const;

export type Selection =
  | { kind: (typeof RECORD_KINDS)[number]; id: string }
  | { kind: "thread"; source: string; threadId: string; flashRef?: string }
  | { kind: "file"; file: Attachment }
  | null;

const selectionKeys = [
  ...RECORD_KINDS,
  "thread",
  "threadSource",
  "around",
  "file",
  "filename",
  "mime",
];
const locationEvent = "bank:navigate";

function subscribe(listener: () => void) {
  window.addEventListener("popstate", listener);
  window.addEventListener(locationEvent, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(locationEvent, listener);
  };
}

export function useURLParams() {
  return new URLSearchParams(useSyncExternalStore(subscribe, () => window.location.search));
}

let replacingHistory = false;

export function navigate(update: (params: URLSearchParams) => void) {
  const url = new URL(window.location.href);
  update(url.searchParams);
  if (url.href === window.location.href) return;
  if (replacingHistory) window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
  window.dispatchEvent(new Event(locationEvent));
}

export function replacingHistoryDuring(action: () => void) {
  replacingHistory = true;
  try {
    action();
  } finally {
    replacingHistory = false;
  }
}

export function readSelection(params: URLSearchParams): Selection {
  for (const kind of RECORD_KINDS) {
    const id = params.get(kind);
    if (id && (kind !== "message" || messageRef.test(id))) return { kind, id };
  }
  const blake3 = params.get("file");
  if (blake3 && /^[a-f0-9]{64}$/.test(blake3)) {
    const filename = params.get("filename") || blake3;
    return { kind: "file", file: { blake3, filename, mime_type: params.get("mime") || "" } };
  }
  const source = params.get("threadSource");
  const threadId = params.get("thread");
  if (!source || !threadId) return null;
  const around = params.get("around");
  const flashRef = around && messageRef.test(around) ? around : undefined;
  return { kind: "thread", source, threadId, flashRef };
}

export function writeSelection(params: URLSearchParams, selection: Selection) {
  for (const key of selectionKeys) params.delete(key);
  if (selection?.kind === "file") {
    params.set("file", selection.file.blake3);
    params.set("filename", selection.file.filename);
    if (selection.file.mime_type) params.set("mime", selection.file.mime_type);
  } else if (selection?.kind === "thread") {
    params.set("thread", selection.threadId);
    params.set("threadSource", selection.source);
    if (selection.flashRef) params.set("around", selection.flashRef);
  } else if (selection) {
    params.set(selection.kind, selection.id);
  }
}

export function select(selection: Selection) {
  navigate((params) => writeSelection(params, selection));
}

export function isSelected(current: Selection, target: Selection) {
  if (!current || !target) return false;
  if (current.kind === "file")
    return target.kind === "file" && current.file.blake3 === target.file.blake3;
  if (current.kind === "thread") {
    if (target.kind === "message") return current.flashRef === target.id;
    return (
      target.kind === "thread" &&
      current.source === target.source &&
      current.threadId === target.threadId
    );
  }
  return current.kind === target.kind && current.id === target.id;
}

export function messageLink(ref: string) {
  const url = new URL(window.location.pathname, window.location.origin);
  url.searchParams.set("message", ref);
  return url.href;
}

const searchTextKeys = ["source", "from", "to", "person", "since", "until", "subject"] as const;

export function readSearch(params: URLSearchParams): SearchParams | null {
  if (!params.has("q")) return null;
  const match = params.get("match");
  const mailbox = Number(params.get("mailbox_id"));
  const attachment = params.get("has_attachment");
  const search: SearchParams = {
    q: params.get("q") || "",
    match: match === "any" || match === "all" ? match : "best",
    mailbox_id: Number.isSafeInteger(mailbox) && mailbox > 0 ? mailbox : undefined,
    has_attachment: attachment === "true" ? true : attachment === "false" ? false : undefined,
  };
  for (const key of searchTextKeys) search[key] = params.get(key) || undefined;
  return search;
}

export function writeSearch(params: URLSearchParams, search: SearchParams) {
  for (const key of ["q", "match", "mailbox_id", "has_attachment", ...searchTextKeys] as const) {
    const value = search[key];
    if (value === undefined) params.delete(key);
    else params.set(key, String(value));
  }
}

const libraryFilterKeys = ["q", "source", "account", "kind", "item_id"] as const;
export type LibraryViewName = "library" | "activity" | "collections" | "media-files";

export function readLibraryFilters(params: URLSearchParams, view: LibraryViewName): LibraryFilters {
  const filters: LibraryFilters = {};
  for (const key of libraryFilterKeys) {
    const value = params.get(`${view}.${key}`);
    if (value) filters[key] = value;
  }
  return filters;
}

export function writeLibraryFilters(
  params: URLSearchParams,
  view: LibraryViewName,
  filters: LibraryFilters,
) {
  for (const key of libraryFilterKeys) {
    const value = filters[key];
    if (value) params.set(`${view}.${key}`, value);
    else params.delete(`${view}.${key}`);
  }
}
