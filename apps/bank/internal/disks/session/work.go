package session

import (
	"context"

	"github.com/aquitano/aqt/apps/bank/internal/disks/config"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

// work answers a request for one kind of work: with Count how much is left,
// and up to Limit items.
func work[T any](m *Manager, id int64, r WorkRequest, count func(*store.Scan, *Work[T]) error, next func(*store.Scan) ([]T, error)) (Work[T], error) {
	return use(m, id, func(s *session) (Work[T], error) {
		w := Work[T]{Items: []T{}}
		if r.Count {
			if err := count(s.sc, &w); err != nil {
				return w, err
			}
		}
		if r.Limit == 0 {
			return w, nil
		}
		page, err := next(s.sc)
		w.Items = append(w.Items, page...)
		return w, err
	})
}

// Hashes pages through the files below the scan root whose digest is
// unknown. Each says whether a hard link already holds its digest, so the
// client can take it without asking per file.
func (m *Manager) Hashes(ctx context.Context, id int64, r WorkRequest) (Work[HashWork], error) {
	return work(m, id, r, func(sc *store.Scan, w *Work[HashWork]) (err error) {
		w.Total, w.Bytes, err = sc.PendingTotals(ctx)
		return err
	}, func(sc *store.Scan) ([]HashWork, error) {
		page, err := sc.NextPending(ctx, store.Pending{ID: r.AfterID, Path: r.AfterPath}, r.Limit)
		if err != nil {
			return nil, err
		}
		reusable, err := sc.ReusableLinks(ctx, page)
		files := make([]HashWork, len(page))
		for i, p := range page {
			files[i] = HashWork{Pending: p, Reusable: reusable[p.ID]}
		}
		return files, err
	})
}

// Archives pages through the archives whose content has no listing at the
// depth their folder asks for.
func (m *Manager) Archives(ctx context.Context, id int64, r WorkRequest) (Work[store.PendingArchive], error) {
	ranges := make([]config.ArchiveRange, len(r.Ranges))
	for i, p := range r.Ranges {
		ranges[i] = config.ArchiveRange(p)
	}
	return work(m, id, r, func(sc *store.Scan, w *Work[store.PendingArchive]) (err error) {
		w.Total, err = sc.ArchiveTotals(ctx, ranges, r.UnpackMaxBytes)
		return err
	}, func(sc *store.Scan) ([]store.PendingArchive, error) {
		return sc.NextArchives(ctx, store.PendingArchive{ID: r.AfterID, Path: r.AfterPath}, r.Limit, ranges, r.UnpackMaxBytes)
	})
}

// Texts pages through the documents whose content has no text.
func (m *Manager) Texts(ctx context.Context, id int64, r WorkRequest) (Work[store.PendingText], error) {
	return work(m, id, r, func(sc *store.Scan, w *Work[store.PendingText]) (err error) {
		w.Total, err = sc.TextTotals(ctx, r.Extensions)
		return err
	}, func(sc *store.Scan) ([]store.PendingText, error) {
		return sc.NextTexts(ctx, store.PendingText{ID: r.AfterID, Path: r.AfterPath}, r.Extensions, r.Limit)
	})
}

// Metadata pages through the files whose content has no embedded metadata.
func (m *Manager) Metadata(ctx context.Context, id int64, r WorkRequest) (Work[MetadataWork], error) {
	return work(m, id, r, func(sc *store.Scan, w *Work[MetadataWork]) (err error) {
		w.Total, err = sc.MetadataTotals(ctx)
		return err
	}, func(sc *store.Scan) ([]MetadataWork, error) {
		page, err := sc.NextMetadata(ctx, store.ContentFile{ID: r.AfterID, Path: r.AfterPath}, r.Limit)
		files := make([]MetadataWork, len(page))
		for i, f := range page {
			files[i] = MetadataWork{ID: f.ID, Path: f.Path, ContentID: f.ContentID, Size: f.Size, Stamp: f.Stamp}
		}
		return files, err
	})
}

// NeedsListing says whether a listing of a content at a depth would be kept
// now. The client asks only for a content it listed already in this scan; for
// the others the page it came from said so.
func (m *Manager) NeedsListing(ctx context.Context, id int64, c ListingCheck) (ListingNeeded, error) {
	return use(m, id, func(s *session) (ListingNeeded, error) {
		l, err := s.sc.StartListing(ctx, c.ContentID, c.Depth, c.UnpackMaxBytes)
		if l != nil {
			l.Abort(ctx)
		}
		return ListingNeeded{Needed: l != nil}, err
	})
}

// ArchivePart is how the catalogue saw a multipart archive's sibling volume.
func (m *Manager) ArchivePart(ctx context.Context, id int64, r ArchivePartRequest) (store.Stamp, error) {
	return use(m, id, func(s *session) (store.Stamp, error) { return s.sc.ArchivePart(ctx, r.Path) })
}
