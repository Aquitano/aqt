import { type } from "arktype";

import { api, json, PAGE_SIZE, rawInput } from "@/lib/api";

const record = { id: "string", kind: "string", title: "string", source: "string" } as const;
const provenance = type({ raw_input: "number", locator: "string" });
const date = type({ value: "string", precision: "string" });
const state = type({
  revision: "number",
  status: "string",
  favorite: "boolean",
  "rating?": "number",
  notes: "string",
  tags: "string[] | null",
  "progress?": "number",
  "progress_unit?": "string",
});
const item = type({
  ...record,
  account: "string",
  external_id: "string",
  description: "string",
  url: "string",
  provider: "string",
  provider_id: "string",
  creators: "string[] | null",
  series: "string",
  "season?": "number",
  "episode?": "number",
  "year?": "number",
  provenance,
  "evidence?": provenance.array(),
  state,
});
const activity = type({
  ...record,
  account: "string",
  item_id: "string",
  occurred: date,
  provenance,
});
const entry = type({ item_id: "string", position: "number", external_id: "string", added: date });
const snapshotFields = { captured: date, completeness: "string" } as const;
const snapshot = type({ ...snapshotFields, entries: entry.array().or("null") });
const snapshotSummary = type({ ...snapshotFields, id: "number", entry_count: "number" });
const collectionFields = {
  ...record,
  account: "string",
  description: "string",
  personal: "boolean",
  revision: "number",
} as const;
const collection = type({ ...collectionFields, "snapshot?": snapshot });
const collectionSummary = type({ ...collectionFields, "snapshot?": snapshotSummary });
const itemSummary = type(record);
const mediaFile = type({
  id: "string",
  source: "string",
  account: "string",
  blake3: "string",
  filename: "string",
  mime_type: "string",
  size_bytes: "number",
});
const page = type({
  source: "string",
  path: "string",
  title: "string",
  body: "string",
  content_hash: "string",
  revision: "string",
  sensitivity: "string",
});
export type MediaItem = typeof item.infer;
export type MediaState = typeof state.infer;
export type Collection = typeof collection.infer;
export type CollectionEntry = typeof entry.infer;
export type ItemSummary = typeof itemSummary.infer;
export type SnapshotSummary = typeof snapshotSummary.infer;
export type MediaFile = typeof mediaFile.infer;
export type RecordedDate = typeof date.infer;
type StateEdit = Omit<MediaState, "revision"> & { expected_revision: number };
type CollectionEdit = Pick<Collection, "title" | "description"> & {
  expected_revision: number;
  entries: CollectionEntry[];
};
export interface LibraryFilters {
  q?: string;
  source?: string;
  account?: string;
  kind?: string;
  item_id?: string;
}
function query(filters: LibraryFilters, offset = 0) {
  const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset) });
  for (const [key, value] of Object.entries<string | undefined>({ ...filters }))
    if (value) params.set(key, value);
  return params;
}
export function getItems(filters: LibraryFilters = {}, offset = 0) {
  return api(`/v1/library/items?${query(filters, offset)}`, item.array());
}
export function getItem(id: string) {
  return api(`/v1/library/items/${encodeURIComponent(id)}`, item);
}
export function getItemSummaries(ids: string[]) {
  return api("/v1/library/items/summaries", itemSummary.array(), json("POST", { ids }));
}
export function createItem(value: Pick<MediaItem, "title" | "kind" | "description" | "url">) {
  return api("/v1/library/items", item, json("POST", value));
}
export function saveState(id: string, edit: StateEdit) {
  return api(`/v1/library/items/${encodeURIComponent(id)}/state`, state, json("PUT", edit));
}
export function getActivity(filters: LibraryFilters = {}, offset = 0) {
  return api(`/v1/library/activity?${query(filters, offset)}`, activity.array());
}
export function getActivityRecord(id: string) {
  return api(`/v1/library/activity/${encodeURIComponent(id)}`, activity);
}
export function getCollections(filters: LibraryFilters = {}, offset = 0) {
  return api(`/v1/library/collections?${query(filters, offset)}`, collectionSummary.array());
}
export function getCollection(id: string) {
  return api(`/v1/library/collections/${encodeURIComponent(id)}`, collection);
}
export function createCollection(
  value: Pick<Collection, "title" | "kind" | "description">,
  entries: CollectionEntry[] = [],
) {
  return api(
    "/v1/library/collections",
    collection,
    json("POST", {
      ...value,
      snapshot: {
        external_id: "",
        captured: { value: "", precision: "unknown" },
        completeness: "complete",
        provenance: { raw_input: 0, locator: "" },
        entries,
      },
    }),
  );
}
export function saveCollection(id: string, edit: CollectionEdit) {
  return api(`/v1/library/collections/${encodeURIComponent(id)}`, collection, json("PUT", edit));
}
export function getMediaFiles(filters: LibraryFilters = {}, offset = 0) {
  return api(`/v1/library/files?${query(filters, offset)}`, mediaFile.array());
}
export function uploadFiles(files: File[], itemId?: string) {
  const body = new FormData();
  for (const file of files) body.append("file", file);
  const params = itemId ? `?${new URLSearchParams({ item_id: itemId })}` : "";
  return api(`/v1/library/files${params}`, mediaFile.array(), { method: "POST", body });
}
export function getPage(id: string) {
  return api(`/v1/library/pages/${encodeURIComponent(id)}`, page);
}
// Options go before the file: the server checks them before it stores bytes.
export function importLibrary(kind: string, file: File, account: string) {
  const body = new FormData();
  body.append("options", JSON.stringify(account.trim() ? { account: account.trim() } : {}));
  body.append("file", file);
  return api(`/v1/import/${encodeURIComponent(kind)}`, rawInput, {
    method: "POST",
    body,
  });
}

export function getCollectionSnapshots(id: string, offset = 0) {
  return api(
    `/v1/library/collections/${encodeURIComponent(id)}/snapshots?${query({}, offset)}`,
    snapshotSummary.array(),
  );
}
export function getCollectionSnapshot(id: string, snapshotId: number) {
  return api(`/v1/library/collections/${encodeURIComponent(id)}/snapshots/${snapshotId}`, snapshot);
}
