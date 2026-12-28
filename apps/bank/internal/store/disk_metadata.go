package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/content"
	"github.com/aquitano/aqt/apps/bank/internal/disks/metadata"
	"github.com/aquitano/aqt/apps/bank/internal/ref"
)

// ContentFile identifies a catalogued copy and the bytes its derived results belong to.
type ContentFile struct {
	ID        int64          `json:"id"`
	Path      string         `json:"path"`
	ContentID int64          `json:"content_id"`
	Size      int64          `json:"size"`
	Digest    content.Digest `json:"blake3"`
	VolumeID  string         `json:"volume_id"`
	Ref       string         `json:"ref"`
	// Stamp is set by NextMetadata, whose readers check the file in place.
	Stamp Stamp `json:"-"`
}

func (sc *Scan) MetadataTotals(ctx context.Context) (int64, error) {
	return sc.unreadTotal(ctx, "metadata", metadata.Extensions)
}

func (sc *Scan) NextMetadata(ctx context.Context, after ContentFile, limit int) ([]ContentFile, error) {
	pending, err := sc.nextUnread(ctx, "metadata", after.ID, after.Path, metadata.Extensions, limit)
	files := make([]ContentFile, len(pending))
	for i, p := range pending {
		files[i] = ContentFile{ID: p.ID, Path: p.Path, ContentID: p.ContentID, Size: p.Size, Stamp: p.Stamp}
	}
	return files, err
}

// MetadataDetail holds only embedded tags; path-dependent information lives on entries.
type MetadataDetail struct {
	Ref string `json:"ref"`
	metadata.Result
	Extracted time.Time `json:"extracted"`
}

func (sc *Scan) SetMetadata(ctx context.Context, contentID int64, result metadata.Result) error {
	tags := cleanJSON(result.Tags)
	data, err := json.Marshal(tags)
	if err != nil {
		return err
	}
	var lines []string
	if result.Status == "ok" {
		for _, key := range slices.Sorted(maps.Keys(result.Tags)) {
			if strings.HasPrefix(key, "ExifTool:") {
				continue
			}
			lines = append(lines, key+": "+fmt.Sprint(cleanJSON(result.Tags[key])))
		}
	}
	tag, err := sc.store.pool.Exec(ctx, `insert into metadata (content_id, status, detail, tags, text) values ($1, $2, $3, $4, $5) on conflict do nothing`, contentID, result.Status, CleanText(result.Detail), data, CleanText(strings.Join(lines, "\n")))
	if err == nil && tag.RowsAffected() > 0 {
		sc.Counts.Metadata++
	}
	return err
}

func cleanJSON(v any) any {
	switch v := v.(type) {
	case string:
		return CleanText(v)
	case map[string]any:
		out := make(map[string]any, len(v))
		for key, value := range v {
			out[CleanText(key)] = cleanJSON(value)
		}
		return out
	case []any:
		out := make([]any, len(v))
		for i, value := range v {
			out[i] = cleanJSON(value)
		}
		return out
	default:
		return v
	}
}

func (s *Store) Metadata(ctx context.Context, entryID int64, cited ref.Content) (MetadataDetail, error) {
	lookup, err := s.lookupContent(ctx, entryID, cited)
	if err != nil {
		return MetadataDetail{}, err
	}
	d, err := one[MetadataDetail](ctx, s.pool, `select `+refSQL+` as ref, m.status, m.detail, m.tags, m.extracted_at as extracted
 from metadata m join contents c on c.id = m.content_id
 where `+contentLookupWhere, lookup...)
	if errors.Is(err, ErrNotFound) {
		return d, fmt.Errorf("no metadata read for that file: %w", err)
	}
	return d, err
}
