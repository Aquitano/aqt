package server

import (
	"context"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/aquitano/aqt/apps/bank/internal/disks/session"
	"github.com/aquitano/aqt/apps/bank/internal/httpapi"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

// MaxBatchBytes bounds a batch. A scan sends one at about 4 MiB, and one
// operation, such as a document's text, can be up to 16 MiB on its own.
const MaxBatchBytes = 64 << 20

const scanProtocol = `bank disk scan, on the machine the disks attach to, writes the catalogue through
these operations: resolveDiskVolume, startDiskScan, then batches of its work with
writeDiskScan, interleaved with the list*Work operations that say what is left to
hash, list, read or tag, and a last batch that finishes the scan. A scan calls
keepDiskScanAlive every keepalive_seconds while it sends nothing else. A scan that
sends nothing for idle_seconds is recorded as interrupted, and a new scan of the
volume replaces one that has sent nothing for two keepalive intervals.`

var (
	ResolveDiskVolume = httpapi.Op[VolumeInput, store.Volume]{Operation: diskWriteOp(httpapi.Operation{ID: "resolveDiskVolume", Method: http.MethodPost, Path: "/v1/disk/volumes/resolve",
		Summary: "Find or record the volume a mounted disk is",
		Description: "Matches the fingerprint against known volumes. A fingerprint that resembles a known volume " +
			"without matching it answers AmbiguousVolume: retry with volume_id if the disk is one of the " +
			"candidates, or new_volume if it is another disk.",
		Errors: []httpapi.Kind{errDiskNotFound, AmbiguousVolume}})}

	StartDiskScan = httpapi.Op[StartInput, session.StartedScan]{Operation: diskWriteOp(httpapi.Operation{ID: "startDiskScan", Method: http.MethodPost, Path: "/v1/disk/scans",
		Summary:     "Start a scan of a folder of a volume",
		Description: scanProtocol,
		Errors:      []httpapi.Kind{errDiskNotFound, errScanRunning}})}

	WriteDiskScan = httpapi.Op[BatchInput, session.BatchResult]{Operation: diskWriteOp(httpapi.Operation{ID: "writeDiskScan", Method: http.MethodPost, Path: "/v1/disk/scans/{id}/batches",
		Summary: "Apply a batch of a scan's work",
		Description: "Applies the operations in order and commits them before answering. Batches are numbered " +
			"from 1; sending the last batch again returns its answer without applying it twice. When a " +
			"listing needs to know whether a catalogued path still holds a file, the batch is not applied " +
			"and answers questions instead: send it again with an answer to each. A batch that fails ends " +
			"the scan as failed.",
		Errors: []httpapi.Kind{errDiskNotFound}})}

	KeepDiskScanAlive = httpapi.Op[ScanIDInput, struct{}]{Operation: diskWriteOp(httpapi.Operation{ID: "keepDiskScanAlive", Method: http.MethodPost, Path: "/v1/disk/scans/{id}/keepalive",
		Summary: "Keep a scan open while it reads a large file",
		Errors:  []httpapi.Kind{errDiskNotFound}})}

	ListDiskScanHashWork = httpapi.Op[WorkInput, session.Work[session.HashWork]]{Operation: diskWriteOp(httpapi.Operation{ID: "listDiskScanHashWork", Method: http.MethodPost, Path: "/v1/disk/scans/{id}/work/hashes",
		Summary: "List files below the scan root whose digest is unknown, in path order",
		Errors:  []httpapi.Kind{errDiskNotFound}})}
	ListDiskScanArchiveWork = httpapi.Op[WorkInput, session.Work[store.PendingArchive]]{Operation: diskWriteOp(httpapi.Operation{ID: "listDiskScanArchiveWork", Method: http.MethodPost, Path: "/v1/disk/scans/{id}/work/archives",
		Summary: "List archives below the scan root without a listing at their folder's depth, in path order",
		Errors:  []httpapi.Kind{errDiskNotFound}})}
	ListDiskScanTextWork = httpapi.Op[WorkInput, session.Work[store.PendingText]]{Operation: diskWriteOp(httpapi.Operation{ID: "listDiskScanTextWork", Method: http.MethodPost, Path: "/v1/disk/scans/{id}/work/texts",
		Summary: "List documents below the scan root whose content has no text, in path order",
		Errors:  []httpapi.Kind{errDiskNotFound}})}
	ListDiskScanMetadataWork = httpapi.Op[WorkInput, session.Work[session.MetadataWork]]{Operation: diskWriteOp(httpapi.Operation{ID: "listDiskScanMetadataWork", Method: http.MethodPost, Path: "/v1/disk/scans/{id}/work/metadata",
		Summary: "List files below the scan root whose content has no embedded metadata, in path order",
		Errors:  []httpapi.Kind{errDiskNotFound}})}

	CheckDiskScanListing = httpapi.Op[ListingInput, session.ListingNeeded]{Operation: diskWriteOp(httpapi.Operation{ID: "checkDiskScanListing", Method: http.MethodPost, Path: "/v1/disk/scans/{id}/listings/check",
		Summary: "Say whether a content still needs an archive listing at a depth",
		Errors:  []httpapi.Kind{errDiskNotFound}})}

	GetDiskScanArchivePart = httpapi.Op[PartInput, store.Stamp]{Operation: diskWriteOp(httpapi.Operation{ID: "getDiskScanArchivePart", Method: http.MethodPost, Path: "/v1/disk/scans/{id}/archive-part",
		Summary: "Show how the catalogue saw a multipart archive's sibling volume",
		Errors:  []httpapi.Kind{errDiskNotFound}})}
)

func (s *diskAPI) registerScans(api huma.API) {
	serve(api, ResolveDiskVolume, func(ctx context.Context, in *VolumeInput) (store.Volume, error) {
		return s.sessions.Resolve(ctx, in.Body)
	})
	serve(api, StartDiskScan, func(ctx context.Context, in *StartInput) (session.StartedScan, error) {
		return s.sessions.Start(ctx, in.Body)
	})
	serve(api, WriteDiskScan, ofScan(s.sessions.Apply), maxBody(MaxBatchBytes))
	serveEmpty(api, KeepDiskScanAlive, func(_ context.Context, in *ScanIDInput) error { return s.sessions.Touch(in.ID) })
	serve(api, ListDiskScanHashWork, ofScan(s.sessions.Hashes), maxBody(8<<20))
	serve(api, ListDiskScanArchiveWork, ofScan(s.sessions.Archives), maxBody(8<<20))
	serve(api, ListDiskScanTextWork, ofScan(s.sessions.Texts), maxBody(8<<20))
	serve(api, ListDiskScanMetadataWork, ofScan(s.sessions.Metadata), maxBody(8<<20))
	serve(api, CheckDiskScanListing, ofScan(s.sessions.NeedsListing))
	serve(api, GetDiskScanArchivePart, ofScan(s.sessions.ArchivePart))
}

func ofScan[B, O any](do func(context.Context, int64, B) (O, error)) func(context.Context, *ScanInput[B]) (O, error) {
	return func(ctx context.Context, in *ScanInput[B]) (O, error) { return do(ctx, in.ID, in.Body) }
}

func maxBody(n int64) func(*huma.Operation) {
	return func(op *huma.Operation) {
		op.MaxBodyBytes, op.BodyReadTimeout = n, 2*time.Minute
	}
}

type VolumeInput struct {
	Body session.VolumeRequest
}

type StartInput struct {
	Body session.ScanStart
}

type ScanIDInput struct {
	ID int64 `path:"id" minimum:"1"`
}

// ScanInput is a request about one open scan.
type ScanInput[B any] struct {
	ID   int64 `path:"id" minimum:"1"`
	Body B
}

type (
	BatchInput   = ScanInput[session.Batch]
	WorkInput    = ScanInput[session.WorkRequest]
	ListingInput = ScanInput[session.ListingCheck]
	PartInput    = ScanInput[session.ArchivePartRequest]
)
