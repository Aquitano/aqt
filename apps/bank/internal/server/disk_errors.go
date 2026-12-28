package server

import (
	"net/http"
	"reflect"

	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
	"github.com/aquitano/aqt/apps/bank/internal/httpapi"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

var (
	errDiskNotFound = httpapi.Kind{Tag: httpapi.NotFound.Tag, Status: http.StatusNotFound,
		Doc: "No content, entry, volume or scan matches."}
	AmbiguousRef = httpapi.Kind{Tag: "AmbiguousRef", Status: http.StatusConflict,
		Doc: "The ref prefix matches several contents. Retry with one of the candidates' longer refs.",
		Extra: map[string]reflect.Type{
			"ref":        reflect.TypeFor[string](),
			"candidates": reflect.TypeFor[[]store.RefCandidate](),
		}}
	AmbiguousVolume = httpapi.Kind{Tag: "AmbiguousVolume", Status: http.StatusConflict,
		Doc: "The disk resembles known volumes without matching one. Retry with volume_id if it is one of the candidates, or new_volume if it is another disk.",
		Extra: map[string]reflect.Type{
			"fingerprint": reflect.TypeFor[disk.Fingerprint](),
			"candidates":  reflect.TypeFor[[]store.Volume](),
		}}
	errScanRunning = httpapi.Kind{Tag: "ScanRunning", Status: http.StatusConflict,
		Doc: "Another scan of this volume is open and still sending. A scan that has sent nothing for two keepalive intervals is replaced by a new one instead; any open scan ends when it finishes or has sent nothing for its idle time."}
	errClaimLost = httpapi.Kind{Tag: "ClaimLost", Status: http.StatusConflict,
		Doc: "The lease ran out and another worker holds the work now, or the result was saved already. Nothing changed."}
)

// Ambiguous is the documented failure for an ambiguous content ref.
func Ambiguous(err *store.AmbiguousRefError) *httpapi.Error {
	return AmbiguousRef.New(err.Error()).With("ref", err.Ref).With("candidates", err.Candidates)
}
