package store

import (
	"context"
	"html"
	"strings"
	"unicode"

	"github.com/aquitano/aqt/apps/bank/internal/disks/ai"
	"github.com/aquitano/aqt/apps/bank/internal/search"
)

var nameFields = []search.Field{{Name: "name", Boost: 3}, {Name: "path"}, {Name: "name_ngram", Fragment: true}}

// parseQuery reads o.Query with the archive's one grammar. ok is false when
// it holds no letter or digit, which matches nothing rather than everything.
func parseQuery(o SearchOptions) (q search.Query, ok bool, err error) {
	if !strings.ContainsFunc(o.Query, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }) {
		return q, false, nil
	}
	q, err = search.Parse(o.Query, o.Match)
	q.Exact = o.Exact
	return q, err == nil, err
}

func searchExt(ext string) string {
	return strings.ToLower(strings.TrimPrefix(ext, "."))
}

func (q *diskSearch) entryFilters(c copies) []string {
	var where []string
	switch len(c.volumes) {
	case 0:
	case 1:
		where = append(where, "e.volume_id = "+q.next(c.volumes[0]))
	default:
		where = append(where, "e.volume_id = any("+q.next(c.volumes)+"::uuid[])")
	}
	if c.under != "" {
		path := strings.TrimSuffix(c.under, "/")
		under := `(e.path collate "C" > ` + q.next(path+"/") + ` and e.path collate "C" < ` + q.next(path+"0") + `)`
		if c.self {
			under = `(e.path = ` + q.next(path) + ` or ` + under + `)`
		}
		where = append(where, under)
	}
	if c.ext != nil {
		where = append(where, "e.ext = "+q.next(*c.ext))
	}
	return where
}

// TextHit is a content whose text matches, with the places it lives, present
// copies first.
type TextHit struct {
	ContentID int64   `json:"-"`
	Ref       string  `json:"ref"`
	Snippet   string  `json:"snippet"`
	Score     float64 `json:"score,omitempty"`
	Places    []Hit   `json:"places"`
}

type AIHit struct {
	TextHit
	ai.Key
}

// SearchDiskTexts finds documents whose text holds the words. The filters apply
// to where a copy lives and what it is named; folders hold no text.
func (s *Store) SearchDiskTexts(ctx context.Context, o SearchOptions) ([]TextHit, error) {
	return textHits(s.searchTextTable(ctx, o, "texts t", "t.content_id", ""))
}

func (s *Store) SearchMetadata(ctx context.Context, o SearchOptions) ([]TextHit, error) {
	return textHits(s.searchTextTable(ctx, o, "metadata t", "t.content_id", ""))
}

func textHits(found []AIHit, err error) ([]TextHit, error) {
	hits := make([]TextHit, len(found))
	for i, h := range found {
		hits[i] = h.TextHit
	}
	return hits, err
}

func (s *Store) SearchAI(ctx context.Context, o SearchOptions) ([]AIHit, error) {
	return s.searchTextTable(ctx, o, "ai_results t", "t.id", ", t.task, t.provider, t.model, t.prompt_version", "t.status in ('ok', 'truncated')")
}

// from, key, columns and filters are package-owned literals, never parameters.
func (s *Store) searchTextTable(ctx context.Context, o SearchOptions, from, key, columns string, filters ...string) ([]AIHit, error) {
	if o.Kind != "" && o.Kind != "file" {
		return nil, nil
	}
	parsed, ok, err := parseQuery(o)
	if err != nil || !ok {
		return nil, err
	}
	q := &diskSearch{where: filters, order: "paradedb.score(" + key + ") desc, " + key}
	q.where = append(q.where, key+" @@@ "+parsed.Clause(textFields, q.next), q.holders("t.content_id", copiesOf(o, false)))
	hits, err := collect[AIHit](ctx, s.pool, `select t.content_id, `+refSQL+` as ref, paradedb.score(`+key+`) as score,
		coalesce(paradedb.snippet(t.text, start_tag => '', end_tag => '', max_num_chars => 200), '') as snippet`+columns+`
		from `+from+` join contents c on c.id = t.content_id`+q.tail(o), q.args...)
	if err != nil {
		return nil, err
	}
	ids := make([]int64, len(hits))
	for i, h := range hits {
		ids[i] = h.ContentID
	}
	places, err := s.occurrences(ctx, ids, 0, false, copiesOf(o, false))
	for i := range hits {
		h := &hits[i]
		h.Snippet, h.Places = html.UnescapeString(h.Snippet), places[h.ContentID]
	}
	return hits, err
}

// holders requires an entry within the filters that holds the content now
// or, when c includes previous versions, held it before its bytes changed.
// The open version stands for the current content, so one EXISTS covers
// both: Postgres turns it into a semi join, where an OR of two EXISTS
// became hashed subplans that read every version.
func (q *diskSearch) holders(contentID string, c copies) string {
	place := []string{"e.content_id = " + contentID}
	from := "entries e"
	if c.previous {
		place = []string{"ver.content_id = " + contentID}
		from = "entry_versions ver join entries e on e.id = ver.entry_id"
	}
	place = append(place, q.entryFilters(c)...)
	return "exists (select 1 from " + from + " where " + strings.Join(place, " and ") + ")"
}
