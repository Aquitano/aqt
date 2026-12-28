package library

import (
	"errors"
	"iter"
	"slices"
	"strings"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/content"
	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/fieldhash"
	"github.com/aquitano/aqt/apps/bank/internal/page"
)

var ErrConflict = errors.New("library revision conflict")
var ErrReadOnly = fail.Invalidf("imported collections cannot be edited; create a personal collection")

type Identity struct {
	Source     string `json:"source"`
	Account    string `json:"account"`
	ExternalID string `json:"external_id"`
}

type Date struct {
	Value     string `json:"value"`
	Precision string `json:"precision"`
}

// Provenance names the raw input a record was read from and where inside it.
// RawInput is zero for a record nobody imported, such as a manual item.
type Provenance struct {
	RawInput int64  `json:"raw_input"`
	Locator  string `json:"locator"`
}

type Item struct {
	Identity
	ID              string       `json:"id"`
	Kind            string       `json:"kind"`
	Title           string       `json:"title"`
	Description     string       `json:"description"`
	URL             string       `json:"url"`
	Provider        string       `json:"provider"`
	ProviderID      string       `json:"provider_id"`
	Creators        []string     `json:"creators"`
	Series          string       `json:"series"`
	Album           string       `json:"album"`
	Year            *int         `json:"year,omitempty"`
	Season          *int         `json:"season,omitempty"`
	Episode         *int         `json:"episode,omitempty"`
	DurationSeconds *int         `json:"duration_seconds,omitempty"`
	Provenance      Provenance   `json:"provenance"`
	Evidence        []Provenance `json:"evidence"`
	State           State        `json:"state"`
	FileIDs         []string     `json:"file_ids"`
}

type Activity struct {
	Identity
	ID              string       `json:"id"`
	ItemID          string       `json:"item_id"`
	Kind            string       `json:"kind"`
	Title           string       `json:"title"`
	Occurred        Date         `json:"occurred"`
	DurationSeconds *int         `json:"duration_seconds,omitempty"`
	Provenance      Provenance   `json:"provenance"`
	Evidence        []Provenance `json:"evidence"`
}

type Entry struct {
	ItemID     string `json:"item_id"`
	Position   int    `json:"position"`
	ExternalID string `json:"external_id"`
	Added      Date   `json:"added"`
}

type Snapshot struct {
	ID           int64      `json:"id,omitempty"`
	ExternalID   string     `json:"external_id"`
	Captured     Date       `json:"captured"`
	Completeness string     `json:"completeness"`
	Provenance   Provenance `json:"provenance"`
	Entries      []Entry    `json:"entries"`
}

type SnapshotSummary struct {
	ID           int64      `json:"id"`
	ExternalID   string     `json:"external_id"`
	Captured     Date       `json:"captured"`
	Completeness string     `json:"completeness"`
	Provenance   Provenance `json:"provenance"`
	EntryCount   int        `json:"entry_count"`
}

type CollectionSummary struct {
	Identity
	ID          string           `json:"id"`
	Kind        string           `json:"kind"`
	Title       string           `json:"title"`
	Description string           `json:"description"`
	Personal    bool             `json:"personal"`
	Revision    int64            `json:"revision"`
	Snapshot    *SnapshotSummary `json:"snapshot,omitempty"`
}

type ItemSummary struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Kind   string `json:"kind"`
	Source string `json:"source"`
}

type ItemSummaryRequest struct {
	IDs []string `json:"ids"`
}

func (r ItemSummaryRequest) Validate() error {
	if len(r.IDs) > 50 {
		return fail.Invalidf("at most 50 item IDs are allowed")
	}
	for _, id := range r.IDs {
		if id == "" || len(id) > 4096 || strings.ContainsRune(id, 0) {
			return fail.Invalidf("invalid item ID")
		}
	}
	return nil
}

type Collection struct {
	Identity
	ID          string    `json:"id"`
	Kind        string    `json:"kind"`
	Title       string    `json:"title"`
	Description string    `json:"description"`
	Personal    bool      `json:"personal"`
	Revision    int64     `json:"revision"`
	Snapshot    *Snapshot `json:"snapshot,omitempty"`
}

type State struct {
	Revision     int64    `json:"revision"`
	Status       string   `json:"status"`
	Favorite     bool     `json:"favorite"`
	Progress     int      `json:"progress"`
	ProgressUnit string   `json:"progress_unit"`
	Rating       *int     `json:"rating,omitempty"`
	Notes        string   `json:"notes"`
	Tags         []string `json:"tags"`
}

type StateEdit struct {
	ExpectedRevision int64    `json:"expected_revision"`
	Status           string   `json:"status"`
	Favorite         bool     `json:"favorite"`
	Progress         int      `json:"progress"`
	ProgressUnit     string   `json:"progress_unit"`
	Rating           *int     `json:"rating,omitempty"`
	Notes            string   `json:"notes"`
	Tags             []string `json:"tags"`
}

type CollectionEdit struct {
	ExpectedRevision int64   `json:"expected_revision"`
	Title            string  `json:"title"`
	Description      string  `json:"description"`
	Entries          []Entry `json:"entries"`
}

type File struct {
	Identity
	ID         string         `json:"id"`
	BLAKE3     content.Digest `json:"blake3"`
	Filename   string         `json:"filename"`
	MimeType   string         `json:"mime_type"`
	SizeBytes  int64          `json:"size_bytes"`
	ItemIDs    []string       `json:"item_ids"`
	Provenance Provenance     `json:"provenance"`
	TextStatus string         `json:"text_status"`
}

type Page struct {
	Identity
	ID          string     `json:"id"`
	Path        string     `json:"path"`
	Title       string     `json:"title"`
	Body        string     `json:"body"`
	Answers     []string   `json:"answers"`
	Tags        []string   `json:"tags"`
	Aliases     []string   `json:"aliases"`
	ContentHash string     `json:"content_hash"`
	Revision    string     `json:"revision"`
	Sensitivity string     `json:"sensitivity"`
	Provenance  Provenance `json:"provenance"`
}

type ImportBatch struct {
	Version     int          `json:"version"`
	Items       []Item       `json:"items"`
	Activity    []Activity   `json:"activity"`
	Collections []Collection `json:"collections"`
	Files       []File       `json:"files"`
	Pages       []Page       `json:"pages"`
}

type ImportResult struct {
	Duplicates  int `json:"duplicates"`
	Items       int `json:"items"`
	Activity    int `json:"activity"`
	Collections int `json:"collections"`
	Files       int `json:"files"`
	Pages       int `json:"pages"`
}

type ListOptions struct {
	Match   string
	Exact   bool
	Query   string
	Source  string
	Account string
	Kind    string
	ItemID  string
	Limit   int
	Offset  int
	Since   string
	Until   string
}

// StableID derives a record's id from its identity. For the record kinds the id
// is also the record's ref, such as item:<32 hex>.
func StableID(kind string, identity Identity) string {
	return kind + ":" + fieldhash.Hex(kind, identity.Source, identity.Account, identity.ExternalID)[:32]
}

func (d Date) Validate() error {
	switch d.Precision {
	case "", "unknown":
		if d.Value != "" {
			return fail.Invalidf("unknown date must have an empty value")
		}
	case "day":
		if _, err := time.Parse("2006-01-02", d.Value); err != nil {
			return fail.Invalidf("invalid day: %v", err)
		}
	case "instant":
		if _, err := time.Parse(time.RFC3339Nano, d.Value); err != nil {
			return fail.Invalidf("invalid instant: %v", err)
		}
	default:
		return fail.Invalidf("date precision must be unknown, day or instant")
	}
	return nil
}

func (o ListOptions) Validate() error {
	if !slices.Contains([]string{"", "best", "all", "any"}, o.Match) {
		return fail.Invalidf("match must be best, all or any")
	}
	if !slices.Contains([]string{"", "message", "item", "activity", "collection", "file", "page", "video", "movie", "series", "episode", "track", "album", "podcast", "book", "article", "other", "watch", "listen", "read", "play", "view", "purchase", "playlist", "library", "watchlist", "list"}, o.Kind) {
		return fail.Invalidf("unsupported kind %q", o.Kind)
	}
	if err := page.Check(page.Limit(o.Limit), o.Offset); err != nil {
		return err
	}
	for _, v := range []string{o.Since, o.Until} {
		if v != "" {
			if _, err := time.Parse("2006-01-02", v); err != nil {
				if _, err = time.Parse(time.RFC3339Nano, v); err != nil {
					return fail.Invalidf("date filters require YYYY-MM-DD or RFC3339")
				}
			}
		}
	}
	if len(o.Query) > 4096 {
		return fail.Invalidf("query exceeds 4096 bytes")
	}
	return nil
}

func validIdentity(v Identity) error {
	if strings.TrimSpace(v.Source) == "" || strings.TrimSpace(v.ExternalID) == "" {
		return fail.Invalidf("source and external_id are required")
	}
	for _, s := range []string{v.Source, v.Account, v.ExternalID} {
		if len(s) > 4096 || strings.ContainsRune(s, 0) {
			return fail.Invalidf("invalid identity")
		}
	}
	return nil
}

func validateEntries(entries []Entry) error {
	positions := map[int]bool{}
	if len(entries) > 100000 {
		return fail.Invalidf("too many collection entries")
	}
	for _, entry := range entries {
		if entry.ItemID == "" || entry.Position < 0 || positions[entry.Position] {
			return fail.Invalidf("collection entries require item_id and unique nonnegative positions")
		}
		positions[entry.Position] = true
		if err := entry.Added.Validate(); err != nil {
			return err
		}
	}
	return nil
}

func (e StateEdit) Validate() error {
	if e.ExpectedRevision < 0 || !slices.Contains([]string{"", "planned", "in_progress", "completed", "dropped", "seen", "paused"}, e.Status) {
		return fail.Invalidf("invalid state revision or status")
	}
	if e.Progress < 0 || !slices.Contains([]string{"", "episodes", "pages", "seconds", "percent"}, e.ProgressUnit) || (e.Progress > 0 && e.ProgressUnit == "") || (e.ProgressUnit == "percent" && e.Progress > 100) {
		return fail.Invalidf("invalid progress or progress_unit")
	}
	if e.Rating != nil && (*e.Rating < 1 || *e.Rating > 5) {
		return fail.Invalidf("rating must be 1-5")
	}
	if len(e.Notes) > 1<<20 || len(e.Tags) > 1000 {
		return fail.Invalidf("state exceeds size bounds")
	}
	return nil
}

func (e CollectionEdit) Validate() error {
	if e.ExpectedRevision < 0 || strings.TrimSpace(e.Title) == "" {
		return fail.Invalidf("title and nonnegative expected_revision required")
	}
	return validateEntries(e.Entries)
}

func (b ImportBatch) Validate() error {
	if b.Version != 1 {
		return fail.Invalidf("library bundle version must be 1")
	}
	if len(b.Items)+len(b.Activity)+len(b.Collections)+len(b.Files)+len(b.Pages) > 100000 {
		return fail.Invalidf("library batch exceeds 100000 records")
	}
	for p := range b.Provenances() {
		if p.RawInput < 0 || len(p.Locator) > 4096 || strings.ContainsRune(p.Locator, 0) {
			return fail.Invalidf("provenance needs a raw input id and a locator under 4096 bytes")
		}
	}
	for _, v := range b.Items {
		if v.State.Revision != 0 || v.State.Status != "" || v.State.Favorite || v.State.Rating != nil || v.State.Notes != "" || len(v.State.Tags) > 0 || v.State.Progress != 0 || v.State.ProgressUnit != "" {
			return fail.Invalidf("personal state must be changed through an explicit revision-checked state edit")
		}
		if err := validIdentity(v.Identity); err != nil {
			return err
		}
		if !slices.Contains([]string{"video", "movie", "series", "episode", "track", "album", "podcast", "book", "article", "other"}, v.Kind) || strings.TrimSpace(v.Title) == "" {
			return fail.Invalidf("item requires supported kind and title")
		}
		if (v.Provider == "") != (v.ProviderID == "") {
			return fail.Invalidf("provider and provider_id must be supplied together")
		}
		if v.Year != nil && (*v.Year < 1 || *v.Year > 9999) {
			return fail.Invalidf("year must be 1-9999")
		}
		for _, n := range []*int{v.Season, v.Episode, v.DurationSeconds} {
			if n != nil && *n < 0 {
				return fail.Invalidf("item numbers cannot be negative")
			}
		}
	}
	for _, v := range b.Activity {
		if err := validIdentity(v.Identity); err != nil {
			return err
		}
		if v.ItemID == "" || !slices.Contains([]string{"watch", "listen", "read", "play", "view", "purchase", "other"}, v.Kind) {
			return fail.Invalidf("activity requires item_id and supported kind")
		}
		if err := v.Occurred.Validate(); err != nil {
			return err
		}
		if v.DurationSeconds != nil && *v.DurationSeconds < 0 {
			return fail.Invalidf("duration cannot be negative")
		}
	}
	for _, v := range b.Collections {
		if err := validIdentity(v.Identity); err != nil {
			return err
		}
		if strings.TrimSpace(v.Title) == "" || !slices.Contains([]string{"playlist", "library", "watchlist", "list"}, v.Kind) {
			return fail.Invalidf("collection requires title and supported kind")
		}
		if v.Personal {
			return fail.Invalidf("import cannot write personal collections")
		}
		if v.Snapshot != nil {
			if v.Snapshot.ExternalID == "" || !slices.Contains([]string{"complete", "partial", "unknown"}, v.Snapshot.Completeness) {
				return fail.Invalidf("snapshot requires external_id and completeness")
			}
			if err := v.Snapshot.Captured.Validate(); err != nil {
				return err
			}
			if err := validateEntries(v.Snapshot.Entries); err != nil {
				return err
			}
		}
	}
	for _, v := range b.Files {
		if err := validIdentity(v.Identity); err != nil {
			return err
		}
		if v.BLAKE3.IsZero() || v.SizeBytes < 0 || v.Filename == "" {
			return fail.Invalidf("file requires BLAKE3, filename and nonnegative size")
		}
	}
	for _, v := range b.Pages {
		if err := validIdentity(v.Identity); err != nil {
			return err
		}
		if v.Path == "" || v.Title == "" || len(v.Body) > 8<<20 {
			return fail.Invalidf("page requires path, title and body under 8 MiB")
		}
	}
	return nil
}

// Provenances yields every provenance in the batch, for the caller to check or
// fill in.
func (b ImportBatch) Provenances() iter.Seq[*Provenance] {
	return func(yield func(*Provenance) bool) {
		record := func(p *Provenance, evidence []Provenance) bool {
			for i := range evidence {
				if !yield(&evidence[i]) {
					return false
				}
			}
			return yield(p)
		}
		for i := range b.Items {
			if !record(&b.Items[i].Provenance, b.Items[i].Evidence) {
				return
			}
		}
		for i := range b.Activity {
			if !record(&b.Activity[i].Provenance, b.Activity[i].Evidence) {
				return
			}
		}
		for i := range b.Collections {
			if s := b.Collections[i].Snapshot; s != nil && !yield(&s.Provenance) {
				return
			}
		}
		for i := range b.Files {
			if !yield(&b.Files[i].Provenance) {
				return
			}
		}
		for i := range b.Pages {
			if !yield(&b.Pages[i].Provenance) {
				return
			}
		}
	}
}
