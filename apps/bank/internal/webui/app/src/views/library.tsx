import { Badge } from "@aqt/ui/components/badge";
import { Input } from "@aqt/ui/components/input";
import { Textarea } from "@aqt/ui/components/textarea";
import { BookOpen, File, Film, Heart, History, ListMusic, Star } from "lucide-react";

import { CreateRecord } from "@/components/create-record";
import { FormField } from "@/components/form";
import {
  COLLECTION_KINDS,
  ITEM_KINDS,
  recordedDate,
  statusLabel,
  UploadFiles,
} from "@/components/library-common";
import { LibraryPage, RecordRow } from "@/components/list";
import { fmtBytes } from "@/lib/format";
import {
  createCollection,
  createItem,
  getActivity,
  getCollections,
  getItems,
  getMediaFiles,
} from "@/lib/library-api";

export function LibraryView() {
  return (
    <LibraryPage
      view="library"
      records="items"
      fetchPage={getItems}
      title="Your library"
      description="Media you saved, watched, read or listened to."
      noun="library"
      kinds={ITEM_KINDS}
      empty="No matching items"
      emptyHint="Add a title or import a media export. An empty result does not mean you have never seen it."
      renderCreate={(onClose) => (
        <CreateRecord
          record="item"
          heading="Add to your library"
          kinds={ITEM_KINDS}
          defaultKind="movie"
          create={(value) =>
            createItem({
              title: value("title"),
              kind: value("kind"),
              url: value("url"),
              description: value("description"),
            })
          }
          onClose={onClose}
        >
          <FormField label="Original link">
            {(id) => <Input id={id} name="url" type="url" placeholder="https://" />}
          </FormField>
          <FormField label="Description">
            {(id) => <Textarea id={id} name="description" />}
          </FormField>
        </CreateRecord>
      )}
    >
      {(item) => (
        <RecordRow
          key={item.id}
          target={{ kind: "item", id: item.id }}
          icon={["book", "article"].includes(item.kind) ? BookOpen : Film}
          title={item.title}
          record={item}
          kind={item.kind}
        >
          {item.year}
          {item.state.status && <Badge variant="secondary">{statusLabel(item.state.status)}</Badge>}
          {item.state.rating !== undefined && (
            <span className="flex items-center gap-1">
              <Star className="size-3" />
              {item.state.rating}/5
            </span>
          )}
          {item.state.favorite && <Heart className="size-3.5 fill-current" aria-label="Favorite" />}
        </RecordRow>
      )}
    </LibraryPage>
  );
}

export function ActivityView() {
  return (
    <LibraryPage
      view="activity"
      records="activity"
      fetchPage={getActivity}
      title="Activity"
      description="Recorded activity, with the dates each source actually provides."
      noun="activity"
      kinds={["watch", "listen", "read", "play", "view", "purchase", "other"]}
      empty="No matching activity"
      emptyHint="Import Netflix or YouTube history to see recorded events here. Missing history remains unknown."
    >
      {(event) => (
        <RecordRow
          key={event.id}
          target={{ kind: "item", id: event.item_id }}
          icon={History}
          title={event.title || "Untitled activity"}
          record={event}
          kind={event.kind}
        >
          <time>{recordedDate(event.occurred)}</time>
        </RecordRow>
      )}
    </LibraryPage>
  );
}

export function CollectionsView() {
  return (
    <LibraryPage
      view="collections"
      records="collections"
      fetchPage={getCollections}
      title="Collections"
      description="Playlists, watchlists and saved libraries."
      noun="collections"
      kinds={COLLECTION_KINDS}
      empty="No matching collections"
      emptyHint="Create a personal watchlist or import a playlist export."
      renderCreate={(onClose) => (
        <CreateRecord
          record="collection"
          heading="New collection"
          kinds={COLLECTION_KINDS}
          defaultKind="watchlist"
          create={(value) =>
            createCollection({ title: value("title"), kind: value("kind"), description: "" })
          }
          onClose={onClose}
        />
      )}
    >
      {(collection) => (
        <RecordRow
          key={collection.id}
          target={{ kind: "collection", id: collection.id }}
          icon={ListMusic}
          title={collection.title}
          record={collection}
          kind={collection.kind}
        >
          <Badge variant="secondary">{collection.personal ? "Personal" : "Imported"}</Badge>
          {collection.snapshot?.entry_count ?? 0} entries
        </RecordRow>
      )}
    </LibraryPage>
  );
}

export function MediaFilesView() {
  return (
    <LibraryPage
      view="media-files"
      records="files"
      fetchPage={getMediaFiles}
      title="Library files"
      description="Uploaded originals and media linked to your library."
      noun="files"
      kinds={[]}
      empty="No matching files"
      emptyHint="Upload one or more files. Files from messages are available in the Attachments tab."
      above={
        <div className="mx-1 mb-5 rounded-xl border p-3">
          <UploadFiles />
        </div>
      }
    >
      {(file) => (
        <RecordRow
          key={file.id}
          target={{ kind: "file", file }}
          icon={File}
          title={file.filename}
          record={file}
          kind={file.mime_type || "Unknown type"}
        >
          {fmtBytes(file.size_bytes)}
        </RecordRow>
      )}
    </LibraryPage>
  );
}
