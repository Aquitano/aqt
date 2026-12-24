package store

import (
	"context"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/aquitano/aqt/apps/bank/internal/search"
)

// The catalogue's ranked lists for the archive's combined search. Each
// returns its best n hits by score, ties broken by the index's key, and how
// many match. A hit for bytes is keyed by their content, so the archive's
// lists and these fuse into one hit per file.

// RankEntries ranks files and folders on disks by name and path. A hashed
// file is its content; a folder or an unhashed file is the entry itself.
func (s *Store) RankEntries(ctx context.Context, q search.Query, n int) (search.List, error) {
	var a args
	return s.ranked(ctx, rankedList{name: "disk name", kind: search.KindFile,
		columns: `e.id as entry_id, e.kind as type, e.name, e.path, e.content_id, e.modified_at as at, e.missing_scan is not null as missing,
			(select coalesce(nullif(v.label, ''), v.id::text) from volumes v where v.id = e.volume_id) as volume`,
		from: "entries e", cond: "e.id @@@ " + q.Clause(nameFields, a.next), key: "e.id",
		scan: func(row pgx.CollectableRow) (search.SearchHit, error) {
			e, err := pgx.RowToStructByNameLax[struct {
				search.FilePlace
				Type      string
				ContentID *int64
			}](row)
			if e.ContentID != nil {
				return search.SearchHit{Title: e.Name, ContentID: *e.ContentID}, err
			}
			e.Kind = "disk"
			return search.SearchHit{Title: e.Name, Type: e.Type, Key: "entry " + strconv.FormatInt(e.EntryID, 10),
				Places: []search.FilePlace{e.FilePlace}, PlaceCount: 1}, err
		}}, &a, n)
}

// RankMembers ranks files inside archives by name and path. A member is a
// hit for the archive that holds it, with the member's path as its snippet.
func (s *Store) RankMembers(ctx context.Context, q search.Query, n int) (search.List, error) {
	var a args
	return s.ranked(ctx, rankedList{name: "archive member", kind: search.KindFile,
		columns: "m.archive_id as content_id, 'contains ' || m.path as snippet",
		from:    "members m", cond: "m.id @@@ " + q.Clause(nameFields, a.next), key: "m.id",
		scan: pgx.RowToStructByNameLax[search.SearchHit]}, &a, n)
}

// RankMetadata ranks contents by their embedded metadata, RankAnalyses by
// what OCR and image descriptions said about them.
func (s *Store) RankMetadata(ctx context.Context, q search.Query, n int) (search.List, error) {
	var a args
	return s.rankText(ctx, "metadata", "metadata t", "t.content_id", q.Clause(textFields, a.next), &a, n)
}

func (s *Store) RankAnalyses(ctx context.Context, q search.Query, n int) (search.List, error) {
	var a args
	return s.rankText(ctx, "analysis", "ai_results t", "t.id", q.Clause(textFields, a.next)+" and t.status in ('ok', 'truncated')", &a, n)
}

// DiskPlaces lists the entries that hold each content now or held it before
// its bytes changed: present copies first, then missing ones, then earlier
// versions, at most max per content, with the count of all.
func (s *Store) DiskPlaces(ctx context.Context, ids []int64, max int) (map[int64][]search.FilePlace, map[int64]int, error) {
	places, counts := map[int64][]search.FilePlace{}, map[int64]int{}
	found, err := collect[struct {
		ContentID int64
		Total     int
		search.FilePlace
	}](ctx, s.pool, `select content_id, 'disk' as kind, id as entry_id, name, path, label as volume, modified_at as at, missing, previous, total from (
		select p.*, row_number() over (partition by content_id order by previous, missing, id) as position,
			count(*) over (partition by content_id) as total
		from (select distinct on (p.content_id, e.id) p.content_id, e.id, e.name, e.path,
				coalesce(nullif(v.label, ''), v.id::text) as label, e.modified_at,
				e.missing_scan is not null as missing, p.previous
			from (select content_id, id as entry_id, false as previous from entries where content_id = any($1)
				union all
				select content_id, entry_id, true from entry_versions where content_id = any($1) and replaced_scan is not null) p
			join entries e on e.id = p.entry_id join volumes v on v.id = e.volume_id
			order by p.content_id, e.id, p.previous) p
		) p where position <= $2 order by content_id, position`, ids, max)
	for _, p := range found {
		places[p.ContentID] = append(places[p.ContentID], p.FilePlace)
		counts[p.ContentID] = p.Total
	}
	return places, counts, err
}
