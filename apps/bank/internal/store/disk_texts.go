package store

import (
	"context"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/aquitano/aqt/apps/bank/internal/ref"
)

// PendingText is a hashed document below the scan root whose content has no
// text yet.
type PendingText struct {
	ID        int64  `json:"id"`
	Path      string `json:"path"`
	Name      string `json:"name"`
	ContentID int64  `json:"content_id"`
	Size      int64  `json:"size"`
	Stamp     Stamp  `json:"stamp"`
}

// unread selects, from $1's hashed files with an extension in $2, those whose
// content table has no row for, between the path bounds $3 and $4.
// table is a package-owned literal.
func unread(table string) string {
	return ` from entries e join contents c on c.id = e.content_id
	where e.volume_id = $1 and e.kind = 'file' and e.hash_state = 'done' and e.missing_scan is null
	  and e.ext = any($2) and not exists (select 1 from ` + table + ` t where t.content_id = e.content_id)
	  and ($3 = '' or e.path collate "C" < $3)`
}

func (sc *Scan) unreadTotal(ctx context.Context, table string, exts []string) (int64, error) {
	lower, upper := sc.subtree()
	return value[int64](ctx, sc.store.pool, `select count(distinct e.content_id)`+unread(table)+` and e.path collate "C" > $4`,
		sc.Volume.ID, exts, upper, lower)
}

func (sc *Scan) nextUnread(ctx context.Context, table string, afterID int64, afterPath string, exts []string, limit int) ([]PendingText, error) {
	lower, upper := sc.subtree()
	if afterID != 0 {
		lower = afterPath
	}
	rows, _ := sc.store.pool.Query(ctx, `select e.id, e.path, e.name, e.content_id, c.size_bytes, `+stampColumns+unread(table)+`
		  and (e.path collate "C", e.id) > ($4, $5)
		order by e.path collate "C", e.id limit $6`,
		sc.Volume.ID, exts, upper, lower, afterID, limit)
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (PendingText, error) {
		var p PendingText
		err := r.Scan(append([]any{&p.ID, &p.Path, &p.Name, &p.ContentID, &p.Size}, p.Stamp.fields()...)...)
		return p, err
	})
}

// TextTotals is the reading work left below the scan root, one per content.
func (sc *Scan) TextTotals(ctx context.Context, exts []string) (int64, error) {
	return sc.unreadTotal(ctx, "texts", exts)
}

// NextTexts returns up to limit documents after the given one, in path order.
// Copies of one content can both come back; the first read settles the other.
func (sc *Scan) NextTexts(ctx context.Context, after PendingText, exts []string, limit int) ([]PendingText, error) {
	return sc.nextUnread(ctx, "texts", after.ID, after.Path, exts, limit)
}

// DocumentText is what reading one document found.
type DocumentText struct {
	Status    string `json:"status"`
	Extractor string `json:"extractor,omitempty"`
	Detail    string `json:"detail,omitempty"`
	Text      string `json:"text"`
}

// SetText records a document's text against its content. A copy of the same
// content read in the meantime, by this scan or another, keeps its row.
//
// The row commits on its own, as SetContent's does: held in the scan's
// transaction while the next document is read, it would block a scan of
// another disk meeting the same content, and two such scans could deadlock.
func (sc *Scan) SetText(ctx context.Context, contentID int64, t DocumentText) error {
	var tag pgconn.CommandTag
	err := pgx.BeginFunc(ctx, sc.store.pool, func(tx pgx.Tx) error {
		if err := lockContentCache(ctx, tx, true); err != nil {
			return err
		}
		var err error
		tag, err = tx.Exec(ctx, `insert into texts (content_id, status, extractor, detail, text) values ($1, $2, $3, $4, $5)
			on conflict do nothing`, contentID, t.Status, t.Extractor, CleanText(t.Detail), CleanText(t.Text))
		return err
	})
	if err == nil && tag.RowsAffected() > 0 {
		sc.Counts.Texts++
		sc.Counts.TextChars += int64(utf8.RuneCountInString(t.Text))
	}
	return err
}

// TextInfo is a document's reading outcome without the text.
type TextInfo struct {
	Status    string    `json:"status"`
	Extractor string    `json:"extractor,omitempty"`
	Detail    string    `json:"detail,omitempty"`
	Chars     int64     `json:"chars" doc:"The length of the whole text, in characters."`
	Extracted time.Time `json:"extracted"`
}

const textInfoColumns = `t.status, t.extractor, t.detail, t.chars, t.extracted_at as extracted`

// TextDetail is a document's text, for `bank show content:… --text`.
type TextDetail struct {
	Ref string `json:"ref"`
	TextInfo
	Text string `json:"text" doc:"The text, or the part of it a request asked for."`
}

// Text returns the text read from an entry's content, or from a ref's.
func (s *Store) Text(ctx context.Context, entryID int64, cited ref.Content) (TextDetail, error) {
	lookup, err := s.lookupContent(ctx, entryID, cited)
	if err != nil {
		return TextDetail{}, err
	}
	d, err := one[TextDetail](ctx, s.pool, `select `+refSQL+` as ref, `+textInfoColumns+`, t.text
		from texts t join contents c on c.id = t.content_id
		where `+contentLookupWhere, lookup...)
	if errors.Is(err, ErrNotFound) {
		return d, fmt.Errorf("no text read for that file: %w", err)
	}
	return d, err
}
