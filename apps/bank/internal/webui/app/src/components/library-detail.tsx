import { Badge } from "@aqt/ui/components/badge";
import { buttonVariants } from "@aqt/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@aqt/ui/components/card";
import { Field, FieldGroup, FieldLabel } from "@aqt/ui/components/field";
import { Input } from "@aqt/ui/components/input";
import { Separator } from "@aqt/ui/components/separator";
import { Spinner } from "@aqt/ui/components/spinner";
import { Textarea } from "@aqt/ui/components/textarea";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Heart } from "lucide-react";
import { useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import { DetailHeader, DetailPage, Facts } from "@/components/detail-page";
import { DraftFooter } from "@/components/draft-footer";
import { FilePreview } from "@/components/file-preview";
import { Choice, FormField, plainOptions, type Option } from "@/components/form";
import {
  recordedDate,
  safeExternalURL,
  SourceLabel,
  statusLabel,
  STATUSES,
  UploadFiles,
} from "@/components/library-common";
import { PagedList, useOffsetPages } from "@/components/list";
import { RequestError } from "@/lib/api";
import { keepLatest, useDraft } from "@/lib/draft";
import {
  getActivity,
  getItem,
  getMediaFiles,
  getPage,
  saveState,
  type MediaItem,
  type MediaState,
} from "@/lib/library-api";

function trackingValues(state: MediaState) {
  return {
    status: state.status || "unset",
    rating: state.rating === undefined ? "unset" : String(state.rating),
    favorite: state.favorite,
    notes: state.notes,
    tags: (state.tags ?? []).join(", "),
    progress: String(state.progress ?? 0),
    unit: state.progress_unit || "unset",
  };
}
type TrackingValues = ReturnType<typeof trackingValues>;

const RATINGS = [
  { value: "unset", label: "Not rated" },
  ...[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: `${n} / 5` })),
];
const PROGRESS_UNITS = [
  { value: "unset", label: "Not recorded" },
  ...plainOptions(["episodes", "pages", "seconds", "percent"]),
];

function StateEditor({ item }: { item: MediaItem }) {
  const client = useQueryClient();
  const initial = useMemo(() => trackingValues(item.state), [item.state]);
  const draft = useDraft("tracking", item.id, initial, item.state.revision);
  const { favorite, notes, tags, progress, unit } = draft.value;
  const queryKey = ["library", "item", item.id];
  function setField<K extends keyof TrackingValues>(key: K, value: TrackingValues[K]) {
    draft.setValue((current) => ({ ...current, [key]: value }));
  }
  const mutation = useMutation({
    mutationFn: (submitted: TrackingValues) =>
      saveState(item.id, {
        expected_revision: draft.revision,
        status: submitted.status === "unset" ? "" : submitted.status,
        rating: submitted.rating === "unset" ? undefined : Number(submitted.rating),
        favorite: submitted.favorite,
        notes: submitted.notes,
        tags: [
          ...new Set(
            submitted.tags
              .split(",")
              .map((tag) => tag.trim())
              .filter(Boolean),
          ),
        ],
        progress: submitted.unit === "unset" ? 0 : Number(submitted.progress),
        progress_unit: submitted.unit === "unset" ? "" : submitted.unit,
      }),
    onSuccess: async (state, submitted) => {
      draft.acceptSaved(trackingValues(state), state.revision, submitted);
      client.setQueryData<MediaItem>(queryKey, (current) => ({
        ...(current ?? item),
        state: keepLatest(current?.state, state),
      }));
      await client.invalidateQueries({ queryKey: ["library", "items"] });
      await client.invalidateQueries({ queryKey: ["find"] });
    },
    onError: (error) => {
      if (error instanceof RequestError && error.status === 409)
        void client.invalidateQueries({ queryKey });
    },
  });
  const choice = (key: "status" | "rating" | "unit", label: string, options: Option<string>[]) => (
    <FormField label={label}>
      {(id) => (
        <Choice
          id={id}
          label={label}
          value={draft.value[key]}
          onChange={(value) => setField(key, value)}
          options={options}
        />
      )}
    </FormField>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Your tracking</CardTitle>
        <CardDescription>
          These choices are yours. Imported activity does not change them.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!draft.newer) mutation.mutate(draft.value);
          }}
        >
          <FieldGroup className="gap-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {choice("status", "Status", STATUSES)}
              {choice("rating", "Rating", RATINGS)}
              <FormField label="Progress">
                {(id) => (
                  <Input
                    id={id}
                    type="number"
                    min="0"
                    max={unit === "percent" ? 100 : undefined}
                    step="1"
                    disabled={unit === "unset"}
                    value={progress}
                    onChange={(event) => setField("progress", event.target.value)}
                  />
                )}
              </FormField>
              {choice("unit", "Unit", PROGRESS_UNITS)}
            </div>
            <Field orientation="horizontal">
              <input
                id="item-favorite"
                type="checkbox"
                checked={favorite}
                onChange={(event) => setField("favorite", event.target.checked)}
                className="size-4 accent-primary"
              />
              <FieldLabel htmlFor="item-favorite">
                <Heart className="size-4" />
                Favorite
              </FieldLabel>
            </Field>
            <FormField label="Tags">
              {(id) => (
                <Input
                  id={id}
                  value={tags}
                  onChange={(event) => setField("tags", event.target.value)}
                  placeholder="Separate tags with commas"
                />
              )}
            </FormField>
            <FormField label="Notes">
              {(id) => (
                <Textarea
                  id={id}
                  rows={4}
                  value={notes}
                  onChange={(event) => setField("notes", event.target.value)}
                  placeholder="Your thoughts about this item"
                />
              )}
            </FormField>
          </FieldGroup>
          <DraftFooter draft={draft} mutation={mutation} queryKey={queryKey} label="Save tracking">
            <Facts
              facts={[
                ["Status", statusLabel(initial.status)],
                ["Rating", initial.rating === "unset" ? "Not rated" : `${initial.rating} / 5`],
                ["Favorite", initial.favorite ? "Yes" : "No"],
                [
                  "Progress",
                  initial.unit === "unset" ? "Not recorded" : `${initial.progress} ${initial.unit}`,
                ],
                ["Tags", initial.tags || "None"],
                ["Notes", initial.notes || "None"],
              ]}
            />
          </DraftFooter>
        </form>
      </CardContent>
    </Card>
  );
}
function ItemFiles({ id }: { id: string }) {
  const filters = { item_id: id };
  const files = useOffsetPages(["library", "files", filters], (offset) =>
    getMediaFiles(filters, offset),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Files</CardTitle>
        <CardDescription>Original files linked to this item.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <UploadFiles itemId={id} />
        <PagedList query={files} rows={files.data} loading={<Spinner />} more="Load more files">
          {(file) => <FilePreview key={file.id} file={file} />}
        </PagedList>
      </CardContent>
    </Card>
  );
}

function ItemActivity({ id }: { id: string }) {
  const filters = { item_id: id };
  const activity = useOffsetPages(["library", "activity", filters], (offset) =>
    getActivity(filters, offset),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Recorded activity</CardTitle>
        <CardDescription>Each row is an observation from its source.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <PagedList
          query={activity}
          rows={activity.data}
          loading={<Spinner />}
          empty={
            <p className="text-sm text-muted-foreground">
              No activity is recorded for this item. Its viewing history is unknown.
            </p>
          }
          more="Load more activity"
        >
          {(event) => (
            <div key={event.id} className="flex flex-col gap-1 rounded-lg bg-muted/50 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Badge variant="outline">{event.kind}</Badge>
                <time className="text-xs text-muted-foreground">
                  {recordedDate(event.occurred)}
                </time>
              </div>
              <SourceLabel source={event.source} account={event.account} />
              {event.provenance.locator && (
                <p className="text-xs break-all text-muted-foreground">
                  {event.provenance.locator}
                </p>
              )}
            </div>
          )}
        </PagedList>
      </CardContent>
    </Card>
  );
}

function ItemProvenance({ item }: { item: MediaItem }) {
  const { provenance, evidence = [] } = item;
  return (
    <details className="text-xs text-muted-foreground">
      <summary className="mb-3 cursor-pointer">Source and identity</summary>
      <Facts
        facts={[
          ["Item", item.id],
          ["Source ID", item.external_id],
          ["Provider", item.provider ? `${item.provider}: ${item.provider_id}` : undefined],
          ["Raw input", provenance.raw_input > 0 ? `#${provenance.raw_input}` : undefined],
          ["Location", provenance.locator || undefined],
        ]}
      />
      {evidence.length > 0 && (
        <div className="mt-4 flex flex-col gap-2">
          <h3 className="font-medium">Retained source references</h3>
          <ul className="flex flex-col gap-2">
            {evidence.map(({ raw_input, locator }) => (
              <li key={`${raw_input} ${locator}`} className="rounded-lg border p-2 break-all">
                <p>Raw input #{raw_input}</p>
                {locator && <p className="mt-1">{locator}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </details>
  );
}

export function ItemDetail({ id }: { id: string }) {
  const query = useQuery({ queryKey: ["library", "item", id], queryFn: () => getItem(id) });
  return (
    <DetailPage query={query}>
      {(item) => {
        const original = safeExternalURL(item.url);
        const installment = [
          item.series,
          item.season !== undefined && `Season ${item.season}`,
          item.episode !== undefined && `Episode ${item.episode}`,
        ];
        return (
          <>
            <DetailHeader title={item.title} badges={[item.kind, item.year]} record={item}>
              {item.creators?.length ? (
                <p className="text-sm text-muted-foreground">{item.creators.join(", ")}</p>
              ) : null}
              {item.series && (
                <p className="text-sm text-muted-foreground">
                  {installment.filter(Boolean).join(" · ")}
                </p>
              )}
              {item.description && (
                <p className="text-sm whitespace-pre-wrap text-muted-foreground">
                  {item.description}
                </p>
              )}
              {original && (
                <a
                  href={original}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonVariants({
                    variant: "outline",
                    size: "sm",
                    className: "self-start",
                  })}
                >
                  <ExternalLink data-icon="inline-start" />
                  Open original
                </a>
              )}
            </DetailHeader>
            <StateEditor item={item} />
            <ItemActivity id={id} />
            <ItemFiles id={id} />
            <ItemProvenance item={item} />
          </>
        );
      }}
    </DetailPage>
  );
}

export function PageDetail({ id }: { id: string }) {
  const query = useQuery({ queryKey: ["library", "page", id], queryFn: () => getPage(id) });
  return (
    <DetailPage query={query}>
      {(page) => (
        <>
          <DetailHeader title={page.title} badges={["Published knowledge"]} record={page}>
            <p className="text-xs break-all text-muted-foreground">{page.path}</p>
            <p className="text-xs text-muted-foreground">
              Published revision: {page.revision || "not recorded"}. This copy is read-only; the
              Markdown source remains authoritative.
            </p>
          </DetailHeader>
          <Separator />
          <div className="prose prose-sm max-w-none break-words dark:prose-invert">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{page.body}</ReactMarkdown>
          </div>
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">Publication details</summary>
            <p className="mt-2 break-all">Content hash: {page.content_hash || "not recorded"}</p>
            <p>Sensitivity: {page.sensitivity || "unclassified"}</p>
          </details>
        </>
      )}
    </DetailPage>
  );
}
