package scan

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"

	"github.com/aquitano/aqt/apps/bank/internal/disks/metadata"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

func (r *run) readMetadata(ctx context.Context) error {
	total, err := r.sc.MetadataTotals(ctx)
	if err != nil {
		return err
	}
	exiftool := metadata.NewReader(r.o.Config.Metadata.ExifTool)
	defer exiftool.Close()
	// A page is fetched before its results commit, so it can hold two copies.
	read := map[int64]bool{}
	return contents(ctx, r, total, func(p store.ContentFile) int64 { return p.ContentID },
		func(ctx context.Context, after store.ContentFile) ([]store.ContentFile, error) {
			return r.sc.NextMetadata(ctx, after, pageSize)
		},
		func(ctx context.Context, p store.ContentFile) error {
			if r.folders.For(p.Path).SkipContent(p.Path) || read[p.ContentID] {
				return nil
			}
			if max := r.o.Config.Metadata.MaxBytes; max > 0 && p.Size > max {
				r.sc.Skip(p.Path, "too_big", "", "over metadata.max_bytes")
				return nil
			}
			ok, err := r.readOneMetadata(ctx, exiftool, p)
			read[p.ContentID] = ok
			return err
		})
}

func (r *run) readOneMetadata(ctx context.Context, exiftool *metadata.Reader, p store.ContentFile) (bool, error) {
	r.current = p.Path
	r.progress(false)
	w, path, err := r.toolCopy(ctx, r.osPath(p.Path), p.Stamp, r.o.Config.Metadata.MaxBytes)
	if err != nil {
		return false, r.readFailure(ctx, p.Path, fmt.Errorf("metadata: %w", err))
	}
	defer r.closeScratch(w)
	result, err := exiftool.Read(ctx, path)
	switch {
	case ctx.Err() != nil:
		return false, ctx.Err()
	case errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist):
		return false, err
	case err != nil:
		if gone := r.volumeGone(); gone != nil {
			return false, gone
		}
		r.sc.Skip(p.Path, "metadata_failed", "", err.Error())
		r.log.Warn("metadata tool failed; the next scan tries again", "path", p.Path, "err", err)
		return false, nil
	}
	if result.Status == "failed" {
		r.sc.Skip(p.Path, "metadata_failed", "", result.Detail)
	}
	r.log.Debug("metadata read", "path", p.Path, "status", result.Status, "tags", len(result.Tags))
	return true, r.sc.SetMetadata(ctx, p.ContentID, result)
}
