package ingest

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"

	"github.com/aquitano/aqt/apps/tracker/internal/blob"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
	"github.com/aquitano/aqt/apps/tracker/internal/store"
)

const (
	MaxCaptureBytes = 25 << 20
	maxMetaBytes    = 64 << 10
)

var captureReasons = map[string]bool{"initial": true, "recapture": true, "manual": true}

type captureMeta struct {
	CaptureID    uuid.UUID `json:"capture_id"`
	PageViewID   uuid.UUID `json:"page_view_id"`
	DeviceID     uuid.UUID `json:"device_id"`
	CapturedAt   time.Time `json:"captured_at"`
	URL          string    `json:"url"`
	Title        string    `json:"title"`
	Extractor    string    `json:"extractor"`
	Reason       string    `json:"reason"`
	RawCharCount int       `json:"raw_char_count"`
}

func (s *Server) handleCapture(r *http.Request) (any, error) {
	r.Body = http.MaxBytesReader(nil, r.Body, MaxCaptureBytes)
	meta, html, err := readCapture(r)
	if err != nil {
		return nil, err
	}
	key, ok := urlKey(meta.URL)
	if meta.CaptureID == uuid.Nil || meta.PageViewID == uuid.Nil || meta.DeviceID == uuid.Nil ||
		meta.CapturedAt.IsZero() || !ok || !captureReasons[meta.Reason] {
		return nil, badRequest("meta needs capture_id, page_view_id, device_id, captured_at, an http(s) url and a reason of initial|recapture|manual")
	}
	ext, ok := extractor.Lookup(meta.Extractor)
	if !ok {
		return nil, badRequest("unknown extractor")
	}
	if len(html) > ext.Rule.MaxBytes {
		return nil, refusal{http.StatusRequestEntityTooLarge, "html exceeds the rule's max_bytes"}
	}
	hash := blob.Hash(html)
	payload := blob.Compress(html)
	deduplicated, err := s.store.InsertCapture(r.Context(), store.CaptureInput{
		Capture: store.Capture{ID: meta.CaptureID, PageViewID: meta.PageViewID, DeviceID: meta.DeviceID,
			RawHash: hash[:], Extractor: meta.Extractor, CapturedAt: meta.CapturedAt, Reason: meta.Reason,
			URL: meta.URL, BrowserTitle: meta.Title, RawCharCount: meta.RawCharCount},
		URL:     key,
		Blob:    store.RawHTMLBlob{Hash: hash[:], Codec: blob.CodecZstd, RawBytes: len(html), StoredBytes: len(payload), Payload: payload},
		Version: ext.Rule.Version,
	})
	if errors.Is(err, store.ErrUnknownPageView) {
		s.log.Warn("capture for an unknown page view", "capture_id", meta.CaptureID, "page_view_id", meta.PageViewID)
		return nil, refusal{http.StatusUnprocessableEntity, "page_view_id is unknown: send its page_view event before the capture"}
	}
	if err != nil {
		return nil, err
	}
	s.metrics.CapturesIngested.WithLabelValues(meta.Extractor, strconv.FormatBool(deduplicated)).Inc()
	s.metrics.CaptureRawBytes.Add(float64(len(html)))
	if !deduplicated {
		s.metrics.CaptureStoredBytes.Add(float64(len(payload)))
		s.wake()
	}
	s.log.Info("capture", "capture_id", meta.CaptureID, "page_view_id", meta.PageViewID, "host", key.Host,
		"extractor", meta.Extractor, "reason", meta.Reason, "raw_bytes", len(html), "dedup", deduplicated)
	return map[string]any{
		"capture_id": meta.CaptureID, "raw_hash": hex.EncodeToString(hash[:]), "deduplicated": deduplicated}, nil
}

// readCapture pulls the two multipart parts.
func readCapture(r *http.Request) (meta captureMeta, html []byte, err error) {
	mr, err := r.MultipartReader()
	if err != nil {
		return meta, nil, badRequest("expected multipart/form-data")
	}
	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return meta, nil, unreadable(err)
		}
		switch part.FormName() {
		case "meta":
			if err := json.NewDecoder(io.LimitReader(part, maxMetaBytes)).Decode(&meta); err != nil {
				return meta, nil, badRequest("invalid meta: " + err.Error())
			}
		case "html":
			if html, err = io.ReadAll(part); err != nil {
				return meta, nil, unreadable(err)
			}
		}
	}
	if len(html) == 0 {
		return meta, nil, badRequest("missing html part")
	}
	return meta, html, nil
}

func unreadable(err error) error {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return refusal{http.StatusRequestEntityTooLarge, err.Error()}
	}
	return badRequest(err.Error())
}
