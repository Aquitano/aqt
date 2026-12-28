package store

import (
	"context"
	"slices"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/search"
)

// LibraryList names one of the library's ranked lists.
type LibraryList struct {
	name, kind, table string
	fields            []search.Field
	// kinds are the values the table's kind column takes, nil without one.
	kinds []string
	// title and snippet are columns; dated tables have occurred_at.
	title, snippet string
	dated          bool
}

var (
	ItemList = LibraryList{name: "items", kind: search.KindItem, table: "library_items", kinds: search.ItemKinds,
		title: "title", snippet: "description", fields: []search.Field{{Name: "title", Boost: 3}, {Name: "description"},
			{Name: "creators", Boost: 2}, {Name: "series", Boost: 2}, {Name: "album", Boost: 2}, {Name: "provider_id"},
			{Name: "state_notes"}, {Name: "state_tags", Boost: 2}}}
	ActivityList = LibraryList{name: "activity", kind: search.KindActivity, table: "library_activity", kinds: search.ActivityKinds,
		title: "title", dated: true, fields: []search.Field{{Name: "title"}}}
	CollectionList = LibraryList{name: "collections", kind: search.KindCollection, table: "library_collections", kinds: search.CollectionKinds,
		title: "title", snippet: "description", fields: []search.Field{{Name: "title", Boost: 3}, {Name: "description"}}}
	PageList = LibraryList{name: "pages", kind: search.KindPage, table: "library_pages", title: "title", snippet: "body",
		fields: []search.Field{{Name: "title", Boost: 3}, {Name: "aliases", Boost: 3}, {Name: "body"}, {Name: "answers"}, {Name: "tags", Boost: 2}}}
	LibraryFileList = LibraryList{name: "library file name", kind: search.KindFile, table: "library_files", title: "filename",
		fields: filenameField}
)

var libraryLists = map[string]LibraryList{ItemList.table: ItemList, ActivityList.table: ActivityList,
	CollectionList.table: CollectionList, PageList.table: PageList, LibraryFileList.table: LibraryFileList}

// filters are f's filters a library table has, all of them fields of
// its BM25 index. ok is false when the table cannot apply a filter that is set.
func (l LibraryList) filters(f search.Filters, a *args) (where string, ok bool) {
	if f.MessageScoped() || (f.Dated() && !l.dated) || !f.Wants(l.kind) {
		return "", false
	}
	if f.Source != "" {
		where += " and r.source = " + a.next(f.Source)
	}
	if f.Account != "" {
		where += " and r.account = " + a.next(f.Account)
	}
	if kind := f.Subkind(); kind != "" && l.kinds != nil {
		if !slices.Contains(l.kinds, kind) {
			return "", false
		}
		where += " and r.kind = " + a.next(kind)
	}
	if l.dated {
		where += occurredBetween("r", f.Since, f.Until, a)
	}
	return where, true
}

// occurredBetween keeps an instant inside [since, until) and a day whose date
// falls in the dates of since and until. Undated records are left out of a
// dated query.
func occurredBetween(alias string, since, until time.Time, a *args) string {
	if since.IsZero() && until.IsZero() {
		return ""
	}
	instant, day := alias+".occurred_precision = 'instant'", alias+".occurred_precision = 'day'"
	if !since.IsZero() {
		instant += " and " + alias + ".occurred_at >= " + a.next(since)
		day += " and " + alias + ".occurred_at >= " + a.next(utcDay(since))
	}
	if !until.IsZero() {
		instant += " and " + alias + ".occurred_at < " + a.next(until)
		day += " and " + alias + ".occurred_at < " + a.next(utcDay(until))
	}
	return " and ((" + instant + ") or (" + day + "))"
}

// utcDay is the UTC midnight of t's calendar day where t is, which is how a
// day without a time is stored.
func utcDay(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

// SearchLibrary ranks one library list's records. It returns an empty list
// when the list cannot apply a filter f sets.
func (s *Store) SearchLibrary(ctx context.Context, l LibraryList, q search.Query, f search.Filters, n int) (search.List, error) {
	return s.searchLibrary(ctx, l, q, f, n, "")
}

// searchLibrary also keeps to the records linked to itemID, when it is set.
func (s *Store) searchLibrary(ctx context.Context, l LibraryList, q search.Query, f search.Filters, n int, itemID string) (search.List, error) {
	var a args
	where, ok := l.filters(f, &a)
	if !ok {
		return search.List{Name: l.name, Kind: l.kind}, nil
	}
	if itemID != "" {
		where += " and " + libraryItemFilter(l.table, a.next(itemID))
	}
	columns := "r.id as ref, r.source, r." + l.title + " as title"
	if l.kinds != nil {
		columns += ", r.kind as type"
	}
	if l.snippet != "" {
		columns += ", " + snippetOf("r."+l.snippet)
	}
	if l.dated {
		columns += ", r.occurred_at as at, r.occurred_precision = 'day' as day_only"
	}
	if l.kind == search.KindFile {
		columns = "r.content_id, r.source, r." + l.title + " as title"
	}
	return s.ranked(ctx, rankedList{name: l.name, kind: l.kind, columns: columns, from: l.table + " r",
		cond: "r.seq @@@ " + q.Clause(l.fields, a.next) + where, key: "r.seq"}, &a, n)
}
