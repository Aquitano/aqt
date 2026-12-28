import { Button } from "@aqt/ui/components/button";
import { Input } from "@aqt/ui/components/input";
import { cn } from "@aqt/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { CalendarDays, MapPin, Sparkles } from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";

import { ArtworkFigure } from "@/components/gallery/artwork-picker";
import { ArtworkThumb } from "@/components/gallery/artwork-thumb";
import { CosmosShell } from "@/components/gallery/cosmos-shell";
import { EmptyNote } from "@/components/gallery/empty-note";
import { SectionLabel } from "@/components/gallery/section-label";
import type { ArtworkCard } from "@/components/gallery/types";
import {
  type JournalEditor,
  JournalEditorDialog,
} from "@/components/journal/journal-editor-dialog";
import { requireUser } from "@/functions/require-user";
import { type RouterOutputs, useTRPC } from "@/utils/trpc";

export const Route = createFileRoute("/journal")({
  component: JournalPage,
  beforeLoad: requireUser,
});

type Journal = RouterOutputs["journal"]["overview"];
type Visit = Journal["visits"][number];
type Collection = RouterOutputs["journal"]["collections"]["list"][number];

const EMPTY_JOURNAL: Journal = { visits: [], places: [], artists: [], artworkCount: 0 };

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

function JournalPage() {
  const trpc = useTRPC();
  const archive = useQuery(trpc.artworks.list.queryOptions());
  const overview = useQuery(trpc.journal.overview.queryOptions());
  const collections = useQuery(trpc.journal.collections.list.queryOptions());
  const [editor, setEditor] = useState<JournalEditor | null>(null);
  const journal = overview.data ?? EMPTY_JOURNAL;

  const editVisit = ({ id, title, artworks }: Visit) =>
    setEditor({ kind: "visit", id, name: title, artworkIds: artworks.map((work) => work.id) });

  return (
    <CosmosShell active="journal">
      <div className="mx-auto grid w-full max-w-[1320px] gap-10 pt-8 lg:grid-cols-2">
        <section className="lg:col-span-2">
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.4fr)_360px] lg:items-end">
            <div>
              <SectionLabel>Your art life</SectionLabel>
              <h1 className="mt-2 max-w-2xl text-4xl font-semibold tracking-[-0.03em] sm:text-5xl">
                Every encounter, connected.
              </h1>
              <p className="mt-3 max-w-xl text-sm leading-6 text-muted-foreground">
                Return to the places you visited, the works that stayed with you, and the selections
                taking shape across your archive.
              </p>
            </div>
            <div className="grid grid-cols-3 gap-4 rounded-2xl bg-card p-5">
              <Metric label="Visits" value={journal.visits.length} />
              <Metric label="Places" value={journal.places.length} />
              <Metric label="Works saved" value={journal.artworkCount} />
            </div>
          </div>
          <HistoryExplorer journal={journal} onEdit={editVisit} />
        </section>
        <section>
          <SectionIntro label="Field journal" title="Visits">
            Keep the places, exhibitions, and artworks you encountered together. An artwork can
            appear in any number of visits.
          </SectionIntro>
          <VisitForm />
          <div className="mt-4 grid gap-1">
            {journal.visits.map((visit) => (
              <VisitRow key={visit.id} visit={visit} onEdit={() => editVisit(visit)} />
            ))}
            {overview.isSuccess && journal.visits.length === 0 ? (
              <EmptyNote>
                Start with the last exhibition, gallery, or studio visit you remember.
              </EmptyNote>
            ) : null}
          </div>
        </section>
        <section>
          <SectionIntro label="Your selections" title="Collections">
            Build a private exhibition from your archive. Publishing remains unavailable until
            sharing has its own deliberate workflow.
          </SectionIntro>
          <CollectionForm />
          <div className="mt-4 grid gap-4">
            {collections.data?.map((collection) => (
              <CollectionCard
                key={collection.id}
                collection={collection}
                archive={archive.data ?? []}
                onEdit={() => setEditor({ kind: "collection", ...collection })}
              />
            ))}
            {collections.data?.length === 0 ? (
              <EmptyNote>
                Your best works can live here without becoming a public exhibition.
              </EmptyNote>
            ) : null}
          </div>
        </section>
      </div>
      {editor ? (
        <JournalEditorDialog
          key={editor.id}
          editor={editor}
          archive={archive.data ?? []}
          onClose={() => setEditor(null)}
        />
      ) : null}
    </CosmosShell>
  );
}

function SectionIntro({
  label,
  title,
  children,
}: {
  label: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <>
      <SectionLabel>{label}</SectionLabel>
      <h1 className="mt-1 text-3xl font-semibold tracking-[-0.03em]">{title}</h1>
      <p className="mt-2 max-w-lg text-sm leading-6 text-muted-foreground">{children}</p>
    </>
  );
}

function VisitForm() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const createVisit = useMutation(trpc.journal.visits.create.mutationOptions());
  const [form, setForm] = useState({ title: "", venueName: "", city: "" });

  const submit = async () => {
    const title = form.title.trim();
    if (!title) return;
    await createVisit.mutateAsync({
      title,
      venueName: form.venueName.trim() || null,
      city: form.city.trim() || null,
    });
    setForm({ title: "", venueName: "", city: "" });
    await queryClient.invalidateQueries(trpc.journal.overview.pathFilter());
    toast.success("Visit added to your journal");
  };

  return (
    <div className="mt-5 grid gap-2 rounded-2xl bg-card p-5 sm:grid-cols-3">
      <Input
        placeholder="Visit or exhibition"
        value={form.title}
        onChange={(event) => setForm({ ...form, title: event.target.value })}
      />
      <Input
        placeholder="Venue"
        value={form.venueName}
        onChange={(event) => setForm({ ...form, venueName: event.target.value })}
      />
      <div className="flex gap-2">
        <Input
          className="min-w-0 flex-1"
          placeholder="City"
          value={form.city}
          onChange={(event) => setForm({ ...form, city: event.target.value })}
        />
        <Button onClick={() => void submit()} disabled={createVisit.isPending}>
          Add
        </Button>
      </div>
    </div>
  );
}

function CollectionForm() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const createCollection = useMutation(trpc.journal.collections.create.mutationOptions());
  const [form, setForm] = useState({ name: "", description: "" });

  const submit = async () => {
    const name = form.name.trim();
    if (!name) return;
    await createCollection.mutateAsync({ name, description: form.description.trim() || null });
    setForm({ name: "", description: "" });
    await queryClient.invalidateQueries(trpc.journal.collections.pathFilter());
    toast.success("Collection created");
  };

  return (
    <div className="mt-5 rounded-2xl bg-card p-5">
      <div className="grid gap-2 sm:grid-cols-2">
        <Input
          placeholder="Collection name"
          value={form.name}
          onChange={(event) => setForm({ ...form, name: event.target.value })}
        />
        <Input
          placeholder="Short description"
          value={form.description}
          onChange={(event) => setForm({ ...form, description: event.target.value })}
        />
      </div>
      <div className="mt-4 flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">Private. Publishing unavailable.</p>
        <Button onClick={() => void submit()} disabled={createCollection.isPending}>
          Create
        </Button>
      </div>
    </div>
  );
}

function VisitRow({ visit, onEdit }: { visit: Visit; onEdit: () => void }) {
  const place = [visit.venueName, visit.city].filter(Boolean).join(" · ");
  return (
    <div className="-mx-3 flex items-center justify-between gap-4 rounded-xl px-3 py-2 transition-colors hover:bg-secondary/60">
      <div className="min-w-0">
        <h2 className="truncate text-sm font-medium">{visit.title}</h2>
        <p className="mt-0.5 truncate text-sm text-muted-foreground">
          {place || "No location added"} · {visit.artworks.length} artworks
        </p>
      </div>
      <Button variant="ghost" size="sm" onClick={onEdit}>
        Edit artworks
      </Button>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: number }) {
  return (
    <div className="min-w-0">
      <p className="truncate text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tracking-[-0.02em]">{value}</p>
    </div>
  );
}

function HistoryExplorer({
  journal,
  onEdit,
}: {
  journal: Journal;
  onEdit: (visit: Visit) => void;
}) {
  const [place, setPlace] = useState<string | null>(null);
  const [artist, setArtist] = useState<string | null>(null);
  const visits = journal.visits.filter(
    (visit) =>
      (!place || visit.placeLabel === place) &&
      (!artist || visit.artworks.some((work) => work.artist === artist)),
  );
  return (
    <div className="mt-10 grid gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
      <section>
        <div className="flex items-center justify-between gap-4">
          <div>
            <SectionLabel>Explore your history</SectionLabel>
            <h2 className="mt-1 text-lg font-semibold tracking-[-0.02em]">
              A timeline of what you saw.
            </h2>
          </div>
          {place || artist ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setPlace(null);
                setArtist(null);
              }}
            >
              Clear filters
            </Button>
          ) : null}
        </div>
        <div className="mt-6 grid gap-6">
          {visits.map((visit) => (
            <TimelineEntry key={visit.id} visit={visit} onEdit={() => onEdit(visit)} />
          ))}
          {visits.length === 0 ? (
            <EmptyNote
              icon={<CalendarDays />}
              title="Your history starts with one visit."
              className="min-h-56"
            >
              Add a gallery, museum, or studio visit and connect the works you want to remember.
            </EmptyNote>
          ) : null}
        </div>
      </section>
      <aside className="grid content-start gap-4">
        <FilterList
          title="Places"
          items={journal.places.map((entry) => ({
            value: entry.label,
            detail: `${entry.visitCount} visits · ${entry.artworkCount} works`,
          }))}
          active={place}
          onSelect={setPlace}
        />
        <FilterList
          title="Artists you encountered"
          items={journal.artists.map((entry) => ({
            value: entry.name,
            detail: `${entry.artworkCount} works`,
          }))}
          active={artist}
          onSelect={setArtist}
        />
      </aside>
    </div>
  );
}

function TimelineEntry({ visit, onEdit }: { visit: Visit; onEdit: () => void }) {
  return (
    <article className="grid gap-3 sm:grid-cols-[108px_minmax(0,1fr)]">
      <time className="flex items-start gap-2 text-sm text-muted-foreground">
        <CalendarDays className="mt-0.5 size-4" />
        {dateFormatter.format(new Date(visit.startedAt))}
      </time>
      <div className="rounded-2xl bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-lg font-semibold tracking-[-0.02em]">{visit.title}</h3>
            {visit.placeLabel ? (
              <p className="mt-1 flex items-center gap-1.5 text-sm text-muted-foreground">
                <MapPin className="size-3.5" />
                {visit.placeLabel}
              </p>
            ) : null}
          </div>
          <Button variant="ghost" size="sm" onClick={onEdit}>
            Edit
          </Button>
        </div>
        {visit.artworks.length > 0 ? (
          <div className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4">
            {visit.artworks.map((artwork) => (
              <Link
                key={artwork.id}
                to="/artworks/$artworkId"
                params={{ artworkId: artwork.id }}
                className="group block min-w-0"
              >
                <ArtworkFigure artwork={artwork} />
              </Link>
            ))}
          </div>
        ) : (
          <EmptyNote className="mt-4">
            No works connected yet. Edit this visit to add them.
          </EmptyNote>
        )}
      </div>
    </article>
  );
}

function FilterList({
  title,
  items,
  active,
  onSelect,
}: {
  title: string;
  items: { value: string; detail: string }[];
  active: string | null;
  onSelect: (value: string | null) => void;
}) {
  return (
    <section className="rounded-2xl bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {active ? (
          <Button variant="ghost" size="xs" onClick={() => onSelect(null)}>
            Clear
          </Button>
        ) : null}
      </div>
      <div className="-mx-1.5 mt-3 grid gap-0.5">
        {items.map((item) => (
          <button
            key={item.value}
            type="button"
            onClick={() => onSelect(active === item.value ? null : item.value)}
            className={cn(
              "flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors hover:bg-secondary/60",
              active === item.value && "bg-secondary text-foreground",
            )}
          >
            <span className="truncate">{item.value}</span>
            <span className="shrink-0 text-xs text-muted-foreground">{item.detail}</span>
          </button>
        ))}
        {items.length === 0 ? (
          <p className="px-3 text-sm text-muted-foreground">No encounters yet.</p>
        ) : null}
      </div>
    </section>
  );
}

function CollectionCard({
  collection,
  archive,
  onEdit,
}: {
  collection: Collection;
  archive: ArtworkCard[];
  onEdit: () => void;
}) {
  const { coverArtworkId, artworkIds } = collection;
  const coverFirst = new Set(coverArtworkId ? [coverArtworkId, ...artworkIds] : artworkIds);
  const works = [...coverFirst].flatMap((id) => archive.find((work) => work.id === id) ?? []);
  return (
    <article className="rounded-2xl bg-card p-4">
      <div className="grid aspect-[1.65] grid-cols-2 gap-1 overflow-hidden rounded-xl">
        {works.slice(0, 4).map((work) => (
          <ArtworkThumb key={work.id} artwork={work} className="size-full rounded-none" />
        ))}
        {works.length === 0 ? (
          <div className="col-span-2 flex items-center justify-center bg-secondary text-sm text-muted-foreground">
            <Sparkles className="mr-2 size-4" />
            Add your first work
          </div>
        ) : null}
      </div>
      <div className="flex items-start justify-between gap-3 pt-4">
        <div>
          <h2 className="text-lg font-semibold tracking-[-0.02em]">{collection.name}</h2>
          <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
            {collection.description || "A personal selection."}
          </p>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          Private. Publishing unavailable.
        </span>
      </div>
      <div className="mt-4 flex items-center justify-between">
        <span className="text-xs text-muted-foreground">
          {works.length} {works.length === 1 ? "work" : "works"}
        </span>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            size="sm"
            nativeButton={false}
            render={
              <Link to="/collection/$collectionId" params={{ collectionId: collection.id }} />
            }
          >
            Explore
          </Button>
          <Button size="sm" variant="outline" onClick={onEdit}>
            Curate
          </Button>
        </div>
      </div>
    </article>
  );
}
