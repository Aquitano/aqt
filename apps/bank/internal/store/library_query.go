package store

import (
	"context"
	"strings"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/library"
	"github.com/aquitano/aqt/apps/bank/internal/page"
	"github.com/aquitano/aqt/apps/bank/internal/search"
)

const librarySnapshotBase = `(to_jsonb(s)-'collection_id'-'captured_at'-'captured_precision') || jsonb_build_object('captured',bank_library_date(s.captured_at,s.captured_precision))`
const librarySnapshotJSON = librarySnapshotBase + ` || jsonb_build_object('entries',coalesce((select jsonb_agg((to_jsonb(e)-'snapshot_id'-'added_at'-'added_precision') || jsonb_build_object('added',bank_library_date(e.added_at,e.added_precision)) order by e.position) from library_entries e where e.snapshot_id=s.id),'[]'::jsonb))`
const librarySnapshotSummaryJSON = librarySnapshotBase + ` || jsonb_build_object('entry_count',(select count(*) from library_entries e where e.snapshot_id=s.id))`
const librarySnapshotOrder = `s.captured_at desc nulls last,s.id desc`
const libraryCurrentSnapshot = `s.collection_id=r.id and (not r.personal or s.id=(select e.snapshot_id from library_collection_edits e where e.collection_id=r.id and e.revision=r.revision))`
const libraryItemJSON = `(to_jsonb(r)-'seq'-'state_notes'-'state_tags') || jsonb_build_object('evidence',coalesce((select jsonb_agg(jsonb_build_object('raw_input',e.raw_input_id,'locator',e.locator) order by e.raw_input_id,e.locator) from library_item_evidence e where e.item_id=r.id),'[]'::jsonb),'state',coalesce((select to_jsonb(st)-'item_id' from library_state st where st.item_id=r.id),'{"revision":0,"status":"","favorite":false,"progress":0,"progress_unit":"","notes":"","tags":[]}'::jsonb),'file_ids',coalesce((select jsonb_agg(f.file_id order by f.file_id) from library_item_files f where f.item_id=r.id),'[]'::jsonb))`
const libraryCollectionJSON = `(to_jsonb(r)-'seq') || jsonb_build_object('snapshot',(select ` + librarySnapshotJSON + ` from library_snapshots s where ` + libraryCurrentSnapshot + ` order by ` + librarySnapshotOrder + ` limit 1))`
const libraryCollectionSummaryJSON = `(to_jsonb(r)-'seq') || jsonb_build_object('snapshot',(select ` + librarySnapshotSummaryJSON + ` from library_snapshots s where ` + libraryCurrentSnapshot + ` order by ` + librarySnapshotOrder + ` limit 1))`
const libraryActivityJSON = `(to_jsonb(r)-'seq'-'occurred_at'-'occurred_precision') || jsonb_build_object('occurred',bank_library_date(r.occurred_at,r.occurred_precision),'evidence',coalesce((select jsonb_agg(jsonb_build_object('raw_input',e.raw_input_id,'locator',e.locator) order by e.raw_input_id,e.locator) from library_activity_evidence e where e.activity_id=r.id),'[]'::jsonb))`
const libraryFileJSON = `(to_jsonb(r)-'seq'-'ingested_at'-'content_id') || (select jsonb_build_object('blake3',encode(c.blake3,'hex'),'size_bytes',c.size_bytes) from contents c where c.id=r.content_id) || jsonb_build_object('item_ids',coalesce((select jsonb_agg(f.item_id order by f.item_id) from library_item_files f where f.file_id=r.id),'[]'::jsonb),'text_status',coalesce((select status from texts t where t.content_id=r.content_id),'pending'))`

func libraryProjection(table string) string {
	switch table {
	case "library_items":
		return libraryItemJSON
	case "library_collections":
		return libraryCollectionJSON
	case "library_activity":
		return libraryActivityJSON
	case "library_files":
		return libraryFileJSON
	default:
		return "to_jsonb(r)-'seq'"
	}
}

// ParseBoundary reads a date filter: a day, which starts at midnight where the
// server is, or an RFC 3339 instant. Empty is no filter.
func ParseBoundary(v string) (time.Time, error) {
	if v == "" {
		return time.Time{}, nil
	}
	if at, err := time.ParseInLocation(time.DateOnly, v, time.Local); err == nil {
		return at, nil
	}
	at, err := time.Parse(time.RFC3339Nano, v)
	if err != nil {
		return time.Time{}, fail.Invalidf("date filter must be YYYY-MM-DD or RFC3339")
	}
	return at.UTC(), nil
}

func listLibrary[T any](ctx context.Context, s *Store, table string, o library.ListOptions, projections ...string) ([]T, error) {
	if err := o.Validate(); err != nil {
		return nil, err
	}
	o.Limit = page.Limit(o.Limit)
	f := search.Filters{Source: o.Source, Account: o.Account, Kind: o.Kind}
	var err error
	if f.Since, err = ParseBoundary(o.Since); err != nil {
		return nil, err
	}
	if f.Until, err = ParseBoundary(o.Until); err != nil {
		return nil, err
	}
	var a args
	clauses := []string{"true"}
	if o.Source != "" {
		clauses = append(clauses, "r.source="+a.next(o.Source))
	}
	if o.Account != "" {
		clauses = append(clauses, "r.account="+a.next(o.Account))
	}
	if kind := f.Subkind(); kind != "" && table != "library_files" && table != "library_pages" {
		clauses = append(clauses, "r.kind="+a.next(kind))
	}
	if o.ItemID != "" {
		clauses = append(clauses, libraryItemFilter(table, a.next(o.ItemID)))
	}
	if table == "library_activity" {
		clauses = append(clauses, "true"+occurredBetween("r", f.Since, f.Until, &a))
	}
	order := "r.id"
	switch table {
	case "library_items", "library_collections", "library_pages":
		order = "lower(r.title),r.id"
	case "library_files":
		order = "lower(r.filename),r.id"
	case "library_activity":
		order = "r.occurred_at desc nulls last,r.id"
	}
	var window string
	if o.Query == "" {
		window = " limit " + a.next(o.Limit) + " offset " + a.next(o.Offset)
	} else {
		ranked, err := s.rankLibrary(ctx, table, o, f)
		if err != nil {
			return nil, err
		}
		column := "r.id"
		if table == "library_files" {
			column = "r.content_id"
		}
		position := "array_position(" + a.next(ranked) + "::" + map[bool]string{true: "bigint", false: "text"}[table == "library_files"] + "[]," + column + ")"
		clauses, order = append(clauses, position+" is not null"), position+","+order
	}
	projection := libraryProjection(table)
	if len(projections) > 0 {
		projection = projections[0]
	}
	return values[T](ctx, s.pool, "select "+projection+" from "+table+" r where "+strings.Join(clauses, " and ")+" order by "+order+window, a...)
}

func libraryItemFilter(table, item string) string {
	switch table {
	case "library_activity":
		return "r.item_id=" + item
	case "library_files":
		return "exists(select 1 from library_item_files f where f.file_id=r.id and f.item_id=" + item + ")"
	}
	return "true"
}

// rankLibrary ranks a library table's records for a list with a query: the
// page o asks for, as record ids, or as content ids for files, which match
// by name or by the text read from them.
func (s *Store) rankLibrary(ctx context.Context, table string, o library.ListOptions, f search.Filters) (any, error) {
	q, err := search.Parse(o.Query, search.Mode(o.Match))
	if err != nil {
		return nil, err
	}
	q.Exact = o.Exact
	f.Kind = f.Subkind()
	list := libraryLists[table]
	hits, _, err := search.Rank(q, o.Offset, o.Limit, func(q search.Query) ([]search.List, error) {
		n := o.Offset + o.Limit
		named, err := s.searchLibrary(ctx, list, q, f, n, o.ItemID)
		if err != nil || table != "library_files" {
			return []search.List{named}, err
		}
		texts, err := s.searchTexts(ctx, q, n, func(a *args) string {
			where, _ := list.filters(f, a)
			if o.ItemID != "" {
				where += " and " + libraryItemFilter(table, a.next(o.ItemID))
			}
			return " and exists (select 1 from library_files r where r.content_id = t.content_id" + where + ")"
		})
		return []search.List{named, texts}, err
	})
	if err != nil {
		return nil, err
	}
	refs, contents := make([]string, len(hits)), make([]int64, len(hits))
	for i, h := range hits {
		refs[i], contents[i] = h.Ref, h.ContentID
	}
	if table == "library_files" {
		return contents, nil
	}
	return refs, nil
}

func getLibrary[T any](ctx context.Context, s *Store, table, id string) (T, error) {
	return value[T](ctx, s.pool, "select "+libraryProjection(table)+" from "+table+" r where r.id=$1", id)
}

func (s *Store) ListLibraryItems(ctx context.Context, o library.ListOptions) ([]library.Item, error) {
	return listLibrary[library.Item](ctx, s, "library_items", o)
}
func (s *Store) ListLibraryActivity(ctx context.Context, o library.ListOptions) ([]library.Activity, error) {
	return listLibrary[library.Activity](ctx, s, "library_activity", o)
}
func (s *Store) ListLibraryCollections(ctx context.Context, o library.ListOptions) ([]library.Collection, error) {
	return listLibrary[library.Collection](ctx, s, "library_collections", o)
}
func (s *Store) ListLibraryCollectionSummaries(ctx context.Context, o library.ListOptions) ([]library.CollectionSummary, error) {
	return listLibrary[library.CollectionSummary](ctx, s, "library_collections", o, libraryCollectionSummaryJSON)
}
func (s *Store) ListLibraryFiles(ctx context.Context, o library.ListOptions) ([]library.File, error) {
	return listLibrary[library.File](ctx, s, "library_files", o)
}
func (s *Store) ListLibraryPages(ctx context.Context, o library.ListOptions) ([]library.Page, error) {
	return listLibrary[library.Page](ctx, s, "library_pages", o)
}
func (s *Store) LibraryItem(ctx context.Context, id string) (library.Item, error) {
	return getLibrary[library.Item](ctx, s, "library_items", id)
}
func (s *Store) LibraryActivity(ctx context.Context, id string) (library.Activity, error) {
	return getLibrary[library.Activity](ctx, s, "library_activity", id)
}
func (s *Store) LibraryCollection(ctx context.Context, id string) (library.Collection, error) {
	return getLibrary[library.Collection](ctx, s, "library_collections", id)
}
func (s *Store) LibraryFile(ctx context.Context, id string) (library.File, error) {
	return getLibrary[library.File](ctx, s, "library_files", id)
}
func (s *Store) LibraryPage(ctx context.Context, id string) (library.Page, error) {
	return getLibrary[library.Page](ctx, s, "library_pages", id)
}

func (s *Store) LibraryCollectionSnapshots(ctx context.Context, id string) ([]library.Snapshot, error) {
	return libraryHistory[library.Snapshot](ctx, s, "library_collections", id, `select `+librarySnapshotJSON+` from library_snapshots s where collection_id=$1 order by id desc`)
}

func (s *Store) LibraryCollectionSnapshotSummaries(ctx context.Context, id string, o library.ListOptions) ([]library.SnapshotSummary, error) {
	if err := o.Validate(); err != nil {
		return nil, err
	}
	return libraryHistory[library.SnapshotSummary](ctx, s, "library_collections", id, `select `+librarySnapshotSummaryJSON+` from library_snapshots s where collection_id=$1 order by id desc
		limit $2 offset $3`, page.Limit(o.Limit), o.Offset)
}

// libraryHistory is the JSON column sql selects for the record id of
// table, or ErrNotFound without that record.
func libraryHistory[T any](ctx context.Context, s *Store, table, id, sql string, a ...any) ([]T, error) {
	known, err := value[bool](ctx, s.pool, `select exists(select 1 from `+table+` where id=$1)`, id)
	if err != nil {
		return nil, err
	}
	if !known {
		return nil, ErrNotFound
	}
	return values[T](ctx, s.pool, sql, append([]any{id}, a...)...)
}

func (s *Store) LibraryCollectionSnapshot(ctx context.Context, collectionID string, snapshotID int64) (library.Snapshot, error) {
	return value[library.Snapshot](ctx, s.pool, `select `+librarySnapshotJSON+` from library_snapshots s where collection_id=$1 and id=$2`, collectionID, snapshotID)
}

func (s *Store) LibraryItemSummaries(ctx context.Context, ids []string) ([]library.ItemSummary, error) {
	if err := (library.ItemSummaryRequest{IDs: ids}).Validate(); err != nil {
		return nil, err
	}
	return collect[library.ItemSummary](ctx, s.pool, `select i.id,i.title,i.kind,i.source from library_items i join (select id,min(position) position from unnest($1::text[]) with ordinality requested(id,position) group by id) requested on requested.id=i.id order by requested.position`, nonNil(ids))
}
