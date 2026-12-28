package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/aquitano/aqt/apps/bank/internal/content"
	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
	"github.com/aquitano/aqt/apps/bank/internal/ref"
)

// Retrieval is a hashed content and the files that hold it, the one an entry
// ID names first.
type Retrieval struct {
	ID     int64          `json:"-"`
	Ref    string         `json:"ref"`
	Digest content.Digest `json:"blake3"`
	Size   int64          `json:"size"`
	Places []Hit          `json:"places" doc:"Hashed files that hold the content, present ones first. A place marked missing was not found by the last scan of its folder."`
}

func (s *Store) Retrieval(ctx context.Context, entryID int64, cited ref.Content) (Retrieval, error) {
	lookup, err := s.lookupContent(ctx, entryID, cited)
	if err != nil {
		return Retrieval{}, err
	}
	result, err := one[Retrieval](ctx, s.pool, `select c.id, c.blake3 as digest, c.size_bytes as size, `+refSQL+` as ref
		from contents c where `+contentLookupWhere+`
		and ($1::bigint = 0 or exists (select 1 from entries where id = $1 and kind = 'file' and hash_state = 'done'))`, lookup...)
	if errors.Is(err, ErrNotFound) {
		return result, fmt.Errorf("get needs a hashed ordinary file: %w", err)
	}
	if err != nil {
		return result, err
	}
	result.Places, err = collect[Hit](ctx, s.pool, `select `+hitColumns+hitFrom+`
		where e.content_id = $1 and e.kind = 'file' and e.hash_state = 'done'
		order by e.id <> $2, e.missing_scan is not null, v.label, e.path collate "C", e.id`, result.ID, entryID)
	return result, err
}

// MatchMountedVolume applies scan identity rules without updating the catalogue.
func MatchMountedVolume(fp disk.Fingerprint, known []Volume) *Volume {
	var candidates []Volume
	for _, v := range known {
		if v.FS == fp.FS && v.Serial == fp.Serial {
			candidates = append(candidates, v)
		}
	}
	v, _ := chooseVolume(fp, candidates)
	return v
}
