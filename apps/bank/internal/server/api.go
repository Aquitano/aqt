package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"reflect"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humago"

	"github.com/aquitano/aqt/apps/bank/internal/disks/session"
	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/find"
	"github.com/aquitano/aqt/apps/bank/internal/httpapi"
	"github.com/aquitano/aqt/apps/bank/internal/importer"
	"github.com/aquitano/aqt/apps/bank/internal/library"
	"github.com/aquitano/aqt/apps/bank/internal/ref"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

const apiDescription = `bank is one person's archive: messages (mail, chats, AI conversations), a media
library with what was watched, listened to and read, files, published notes, and a
catalogue of the files on disks that come and go, below /v1/disk.

GET /v1/search searches all of it at once; kind narrows the search to one kind of
record. Every record is cited by one ref, kind:value: msg:<16 hex> for a message,
content:<16 to 64 hex> for bytes, and the ID for a library record, such as
item:<32 hex>. GET /v1/refs/{ref} says what any of them names.

A token reads, or reads and writes. An operation that changes the archive names the
write role in its security requirement, and answers Forbidden to a read token.

Lists and searches take limit, 20 by default and at most 500, and those that page by
position take offset, at most 10000. Every failure is JSON with a _tag.`

var (
	GetTimeline = httpapi.Op[TimelineInput, find.Timeline]{Operation: httpapi.Operation{ID: "getTimeline", Method: http.MethodGet, Path: "/v1/timeline", Tag: "timeline",
		Summary: "List what happened between two days, across messages, activity and files",
		Description: "Messages by when they were sent, activity (watching, listening, reading) by when it happened, " +
			"and files on disks by when they were last modified, merged oldest first. limit caps each group on " +
			"its own; truncated names the groups that reached it.",
		Tool: true,
	}}
	ResolveRef = httpapi.Op[ResolveInput, find.Resolved]{Operation: httpapi.Operation{ID: "resolveRef", Method: http.MethodGet, Path: "/v1/refs/{ref}", Tag: "refs",
		Summary: "Say what a cited ref names, whichever store holds it",
		Description: "Takes msg:<16 hex> for a message, a library ID such as item:<32 hex> or file:<32 hex>, or " +
			"content:<16 to 64 hex> for bytes. The answer names the record, the route that returns it in full, " +
			"and where the same bytes are: a message attachment's or library file's copies on disks, and for " +
			"bytes, the messages and library files that hold them as well as the places on disks. The record " +
			"itself comes from getMessage, getLibraryItem, getLibraryActivity, getLibraryCollection, " +
			"getLibraryFile, getLibraryPage or, for bytes, getDiskContent, and the text read from bytes from " +
			"getDiskContentText.",
		Errors: []httpapi.Kind{httpapi.NotFound, AmbiguousRef},
		Tool:   true,
	}}
)

// registerAPI adds every operation to mux. Their document is generated from
// the Go types, and their failures carry a _tag.
func (s *Server) registerAPI(mux *http.ServeMux, requireToken bool) huma.API {
	api := humago.New(mux, httpapi.Config("bank", apiDescription, mintCommand))
	if requireToken {
		api.UseMiddleware(httpapi.RequireToken(api, Tokens(s.dataDir), mintCommand))
	}
	serveLibrary(api, Search, s.search)
	serve(api, ListMailboxes, s.mailboxes)
	serve(api, GetStats, func(ctx context.Context, _ *struct{}) ([]store.SourceStats, error) { return s.db.Stats(ctx) })
	s.registerMessagesAPI(api)
	s.registerContactsAPI(api)
	s.registerAttachmentsAPI(api)
	s.registerLibraryAPI(api)
	s.registerUploadsAPI(api)
	serve(api, GetTimeline, s.timeline)
	serve(api, ResolveRef, func(ctx context.Context, in *ResolveInput) (find.Resolved, error) {
		return find.Resolve(ctx, s.db, in.Ref)
	})
	registerDiskAPI(api, s.db, s.sessions)
	httpapi.Finish(api)
	return api
}

// internal answers for a failure inside the server. The caller learns only
// that it happened; the log has the reason.
func internal(err error) error {
	slog.Error("HTTP request failed", "error", err)
	return httpapi.Internal.New(http.StatusText(http.StatusInternalServerError))
}

// failure is the documented answer for err. An error reaches the caller as
// itself only when its type or a sentinel says what it is; anything else is
// the server's failure, whatever its message.
func failure(err error) error {
	if e, ok := errors.AsType[*httpapi.Error](err); ok {
		return e
	}
	if retired, ok := errors.AsType[*store.RetiredError](err); ok {
		return errRetired.New(retired.Error()).With("retired", retired.Retired)
	}
	if ambiguous, ok := errors.AsType[*store.AmbiguousRefError](err); ok {
		return Ambiguous(ambiguous)
	}
	if taken, ok := errors.AsType[*store.ErrConflict](err); ok {
		return errAliasTaken.New(taken.Error()).With("alias", taken.Alias).With("owner", taken.Owner)
	}
	if ambiguous, ok := errors.AsType[*store.AmbiguousVolumeError](err); ok {
		return AmbiguousVolume.New(ambiguous.Error()).With("fingerprint", ambiguous.Fingerprint).With("candidates", ambiguous.Candidates)
	}
	switch {
	case errors.Is(err, library.ErrConflict):
		return errRevisionConflict.New("This record changed. Reload it before saving again.").With("code", "library_revision_conflict")
	case errors.Is(err, store.ErrScanRunning):
		return errScanRunning.New(err.Error())
	case errors.Is(err, store.ErrClaimLost):
		return errClaimLost.New(err.Error())
	case errors.Is(err, store.ErrNotFound), errors.Is(err, find.ErrNoRecord), errors.Is(err, session.ErrNotOpen):
		return httpapi.NotFound.New(err.Error())
	case errors.Is(err, fail.ErrInvalid):
		return httpapi.Invalid.New(err.Error())
	}
	return internal(err)
}

// serve registers a handler whose errors are answered as failure says.
func serve[I, O any](api huma.API, op httpapi.Op[I, O], handler func(context.Context, *I) (O, error), adjust ...func(*huma.Operation)) *huma.Operation {
	return serveAs(api, op, failure, handler, adjust...)
}

func serveAs[I, O any](api huma.API, op httpapi.Op[I, O], failed func(error) error, handler func(context.Context, *I) (O, error), adjust ...func(*huma.Operation)) *huma.Operation {
	return httpapi.Register(api, op, func(ctx context.Context, in *I) (O, error) {
		out, err := handler(ctx, in)
		if err != nil {
			return out, failed(err)
		}
		// Nothing found is [], where a nil slice would be null.
		if v := reflect.ValueOf(&out).Elem(); v.Kind() == reflect.Slice && v.IsNil() {
			v.Set(reflect.MakeSlice(v.Type(), 0, 0))
		}
		return out, nil
	}, adjust...)
}

func serveEmpty[I any](api huma.API, op httpapi.Op[I, struct{}], handler func(context.Context, *I) error) {
	httpapi.RegisterEmpty(api, op, func(ctx context.Context, in *I) error {
		if err := handler(ctx, in); err != nil {
			return failure(err)
		}
		return nil
	})
}

// orMissing answers a record that was not found with a message naming it.
func orMissing[T any](v T, err error) func(message string) (T, error) {
	return func(message string) (T, error) {
		if errors.Is(err, store.ErrNotFound) {
			return v, httpapi.NotFound.New(message)
		}
		return v, err
	}
}

// Document is the OpenAPI document bank serve answers with, built without a
// database.
func Document(kinds importer.Registry) *huma.OpenAPI {
	return (&Server{kinds: kinds}).registerAPI(http.NewServeMux(), true).OpenAPI()
}

// Spec is Document as JSON.
func Spec(kinds importer.Registry) ([]byte, error) {
	return json.MarshalIndent(Document(kinds), "", "  ")
}

type ResolveInput struct {
	Ref ref.Ref `path:"ref" doc:"The ref as cited, such as msg:<16 hex>."`
}

type TimelineInput struct {
	Since string   `query:"since" required:"true" format:"date" doc:"First day, as YYYY-MM-DD in the server's time zone."`
	Until string   `query:"until" format:"date" doc:"The day after the last day. Default: the day after since."`
	Group []string `query:"group" enum:"message,activity,file" doc:"Only these groups. Default: all three."`
	httpapi.PageSize
}

func (s *Server) timeline(ctx context.Context, in *TimelineInput) (find.Timeline, error) {
	since, err := time.ParseInLocation(time.DateOnly, in.Since, time.Local)
	if err != nil {
		return find.Timeline{}, httpapi.Invalid.New("since is not a YYYY-MM-DD date")
	}
	until := since.AddDate(0, 0, 1)
	if in.Until != "" {
		if until, err = time.ParseInLocation(time.DateOnly, in.Until, time.Local); err != nil || !until.After(since) {
			return find.Timeline{}, httpapi.Invalid.New("until is a YYYY-MM-DD date after since")
		}
	}
	return find.BuildTimeline(ctx, s.db, find.TimelineOptions{Since: since, Until: until, Groups: in.Group, Limit: in.Limit})
}
