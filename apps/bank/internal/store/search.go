package store

import (
	"cmp"
	"context"
	"errors"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/search"
)

// args collects a statement's values and names their placeholders.
type args []any

func (a *args) next(v any) string {
	*a = append(*a, v)
	return "$" + strconv.Itoa(len(*a))
}

func must(clauses []string) string {
	if len(clauses) == 1 {
		return clauses[0]
	}
	return "paradedb.boolean(must => array[" + strings.Join(clauses, ", ") + "])"
}

var (
	messageFields = []search.Field{{Name: "subject", Boost: 3}, {Name: "body"}, {Name: "sender"}, {Name: "recipients"}}
	textFields    = []search.Field{{Name: "text"}}
	filenameField = []search.Field{{Name: "filename", Boost: 3}, {Name: "filename_ngram", Fragment: true}}
)

// messageFilters turns f into clauses a messages BM25 query must also match
// and predicates over m, each starting with " and ". Source, thread and dates
// stay predicates: pg_search applies them inside its scan because the index
// holds those fields. Participants, sender and recipients are clauses,
// because pg_search leaves an array overlap or a pattern match to the heap.
func messageFilters(f search.Filters, a *args) (clauses []string, where string) {
	if f.Source != "" {
		where += " and m.source = " + a.next(f.Source)
	}
	if f.Thread != "" {
		where += " and m.thread_id = " + a.next(f.Thread)
	}
	if !f.Since.IsZero() {
		where += " and m.sent_at >= " + a.next(f.Since)
	}
	if !f.Until.IsZero() {
		where += " and m.sent_at < " + a.next(f.Until)
	}
	if f.Person != "" {
		clauses = append(clauses, "paradedb.term_set('participants', "+a.next(nonNil(f.Participants))+"::text[])")
	}
	if f.From != "" {
		clauses = append(clauses, "paradedb.match('sender', "+a.next(f.From)+", conjunction_mode => true)")
	}
	if f.To != "" {
		clauses = append(clauses, "paradedb.match('recipients', "+a.next(f.To)+", conjunction_mode => true)")
	}
	where += mailPredicates("m", f.MailboxID, f.Subject, f.HasAttachment, a.next)
	return clauses, where
}

func nonNil[T any](s []T) []T {
	if s == nil {
		return []T{}
	}
	return s
}

// rankedList is a search of one BM25 index: the rows of from that match cond,
// best first by the score of the index's key. Columns name fields of
// search.SearchHit; a list whose rows are shaped otherwise sets scan.
type rankedList struct {
	name, kind          string
	columns, from, cond string
	key                 string
	// order breaks ties between equal scores, by key when it is empty.
	order string
	scan  pgx.RowToFunc[search.SearchHit]
}

// ranked reads a list's best n hits and its match count in one round trip.
func (s *Store) ranked(ctx context.Context, l rankedList, a *args, n int) (search.List, error) {
	list := search.List{Name: l.name, Kind: l.kind}
	if l.scan == nil {
		l.scan = func(row pgx.CollectableRow) (search.SearchHit, error) {
			h, err := pgx.RowToStructByNameLax[search.SearchHit](row)
			h.Snippet = Snippet(h.Snippet, "", "")
			return h, err
		}
	}
	from := " from " + l.from + " where " + l.cond
	batch := &pgx.Batch{}
	batch.Queue("select "+l.columns+from+" order by paradedb.score("+l.key+") desc, "+cmp.Or(l.order, l.key)+" limit "+strconv.Itoa(n), *a...).
		Query(func(rows pgx.Rows) (err error) {
			list.Hits, err = pgx.CollectRows(rows, l.scan)
			return err
		})
	batch.Queue("select count(*)"+from, *a...).QueryRow(func(row pgx.Row) error { return row.Scan(&list.Matches) })
	err := s.pool.SendBatch(ctx, batch).Close()
	for i := range list.Hits {
		h := &list.Hits[i]
		h.Kind = l.kind
		if h.ContentID != 0 {
			h.Key = search.ContentKey(h.ContentID)
		} else {
			h.Key = cmp.Or(h.Key, h.Ref)
		}
	}
	return list, err
}

// snippetOf is the window pg_search cuts around a match in column.
func snippetOf(column string) string {
	return "coalesce(paradedb.snippet(" + column + ", '', '', " + strconv.Itoa(snippetChars) + "), '') as snippet"
}

// SearchMessages ranks messages by their subject, body, sender and
// recipients: score, then newest, then id, so a page means the same thing
// twice. It returns n hits.
func (s *Store) SearchMessages(ctx context.Context, q search.Query, f search.Filters, n int) (search.List, error) {
	if err := s.validateMailbox(ctx, f.Source, f.MailboxID); err != nil {
		return search.List{}, err
	}
	var a args
	clauses, where := messageFilters(f, &a)
	words := strings.Join(q.Words(), " ")
	return s.ranked(ctx, rankedList{name: "messages", kind: search.KindMessage,
		columns: `m.ref, m.source, m.thread_id, m.subject as title, m.sent_at as at, ` + snippetOf("m.body") + `, left(m.body, 4000) as body`,
		from:    "messages m", cond: "m.id @@@ " + must(append([]string{q.Clause(messageFields, a.next)}, clauses...)) + where,
		key: "m.id", order: "m.sort_at desc, m.id desc",
		scan: func(row pgx.CollectableRow) (search.SearchHit, error) {
			m, err := pgx.RowToStructByNameLax[struct {
				search.SearchHit
				Body string
			}](row)
			m.Snippet = Snippet(m.Snippet, m.Body, words)
			if m.Title == "" {
				m.Title, _ = headRunes(collapse(m.Body), 100)
			}
			return m.SearchHit, err
		}}, &a, n)
}

// owners restricts a content to those held by an owner f admits: a message
// that passes the message filters or a library file of the source and
// account. Without such filters every content passes. The owners' contents
// are collected first and compared with the index's key, which pg_search
// applies inside its top-N scan; as an EXISTS per match it scored and
// snippeted every match before filtering them.
func owners(contentID string, f search.Filters, a *args) string {
	if f.Source == "" && f.Account == "" && !f.Dated() && !f.MessageScoped() {
		return ""
	}
	var held []string
	if f.Account == "" {
		held = append(held, "select a.content_id from attachments a join messages m on m.id = a.message_id where true"+messageWhere(f, a))
	}
	if !f.Dated() && !f.MessageScoped() {
		where := ""
		if f.Source != "" {
			where += " and lf.source = " + a.next(f.Source)
		}
		if f.Account != "" {
			where += " and lf.account = " + a.next(f.Account)
		}
		held = append(held, "select lf.content_id from library_files lf where true"+where)
	}
	if len(held) == 0 {
		return " and false"
	}
	return " and " + contentID + " = any(array(" + strings.Join(held, " union ") + "))"
}

// messageWhere is messageFilters as one predicate over m.
func messageWhere(f search.Filters, a *args) string {
	clauses, where := messageFilters(f, a)
	if len(clauses) > 0 {
		where = " and m.id @@@ " + must(clauses) + where
	}
	return where
}

// SearchTexts ranks contents by the text read from them, which is indexed
// once per content whichever messages, library files and disks hold it.
func (s *Store) SearchTexts(ctx context.Context, q search.Query, f search.Filters, n int) (search.List, error) {
	return s.searchTexts(ctx, q, n, func(a *args) string { return owners("t.content_id", f, a) })
}

// searchTexts takes the predicate that restricts the contents.
func (s *Store) searchTexts(ctx context.Context, q search.Query, n int, held func(*args) string) (search.List, error) {
	var a args
	return s.rankText(ctx, "text", "texts t", "t.content_id",
		q.Clause(textFields, a.next)+" and t.status in ('ok', 'truncated', 'manual')"+held(&a), &a, n)
}

// rankText ranks contents by a table's text column, whose index has key.
func (s *Store) rankText(ctx context.Context, name, from, key, match string, a *args, n int) (search.List, error) {
	return s.ranked(ctx, rankedList{name: name, kind: search.KindFile, columns: "t.content_id, " + snippetOf("t.text"),
		from: from, cond: key + " @@@ " + match, key: key}, a, n)
}

// SearchAttachmentNames ranks attachments by filename. A content attached to
// many messages comes once per attachment, and fusion keeps its best rank.
func (s *Store) SearchAttachmentNames(ctx context.Context, q search.Query, f search.Filters, n int) (search.List, error) {
	return s.searchAttachmentNames(ctx, q, n, func(a *args) string {
		if f.Source == "" && !f.Dated() && !f.MessageScoped() {
			return ""
		}
		return " and exists (select 1 from messages m where m.id = a.message_id" + messageWhere(f, a) + ")"
	})
}

func (s *Store) searchAttachmentNames(ctx context.Context, q search.Query, n int, held func(*args) string) (search.List, error) {
	var a args
	return s.ranked(ctx, rankedList{name: "attachment name", kind: search.KindFile, columns: "a.content_id, a.filename as title",
		from: "attachments a", cond: "a.content_id @@@ " + q.Clause(filenameField, a.next) + held(&a), key: "a.content_id"}, &a, n)
}

// ContentPlaces are where a content is in the archive, and its ref.
type ContentPlaces struct {
	Ref    string
	Digest string
	Places []search.FilePlace
	Count  int
}

// maxPlaces bounds the places listed per content; Count still counts all.
const maxPlaces = 20

// ContentPlaces lists the messages and library files that hold each content,
// newest message first.
func (s *Store) ContentPlaces(ctx context.Context, ids []int64) (map[int64]ContentPlaces, error) {
	contents, err := collect[struct {
		ID int64
		ContentPlaces
	}](ctx, s.pool, `select c.id, `+refSQL+` as ref, encode(c.blake3, 'hex') as digest from contents c where c.id = any($1)`, ids)
	if err != nil {
		return nil, err
	}
	out := map[int64]ContentPlaces{}
	for _, c := range contents {
		out[c.ID] = c.ContentPlaces
	}
	places, err := collect[struct {
		ContentID int64
		Total     int
		search.FilePlace
	}](ctx, s.pool, `select content_id, kind, ref, name, at, source, thread_id, total from (
		select p.*, row_number() over (partition by content_id order by o desc, n desc) as position,
			count(*) over (partition by content_id) as total
		from (
			select a.content_id, 'message' as kind, m.ref, a.filename as name, m.sent_at as at, m.source, m.thread_id,
				m.sort_at as o, m.id as n
			from attachments a join messages m on m.id = a.message_id where a.content_id = any($1)
			union all
			select f.content_id, 'library_file', f.id, f.filename, null, f.source, '', '-infinity', f.seq
			from library_files f where f.content_id = any($1)
		) p) p where position <= $2 order by content_id, position`, ids, maxPlaces)
	for _, p := range places {
		c := out[p.ContentID]
		c.Places, c.Count = append(c.Places, p.FilePlace), p.Total
		out[p.ContentID] = c
	}
	return out, err
}

// ContactKeys are the participant keys a contact's aliases match, for
// search.Filters.Participants. A name nobody has is a usage mistake: an empty
// result would read as "this person said nothing".
func (s *Store) ContactKeys(ctx context.Context, name string) ([]string, error) {
	c, err := s.GetContact(ctx, name)
	if errors.Is(err, ErrNotFound) {
		return nil, fail.Invalidf("no contact %q — see 'bank contact list'", name)
	}
	if err != nil {
		return nil, err
	}
	return values[string](ctx, s.pool, `select `+aliasKey+` from contact_aliases a where a.contact_id = $1`, c.ID)
}
