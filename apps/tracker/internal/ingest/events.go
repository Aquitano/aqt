package ingest

import (
	"encoding/json"
	"io"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/aquitano/aqt/apps/tracker/internal/store"
	"github.com/aquitano/aqt/apps/tracker/internal/urlnorm"
)

const (
	maxEventBody     = 64 << 20
	maxEventsPerPost = 1000
	maxAppChars      = 256
	maxTitleChars    = 512
)

// wireEvent is the union of every event shape. Ids and times stay strings so
// one malformed event is dropped and counted instead of failing the batch,
// which would leave it stuck in the extension's outbox forever.
type wireEvent struct {
	Type           string `json:"type"`
	ID             string `json:"id"`
	URL            string `json:"url"`
	Title          string `json:"title"`
	StartedAt      string `json:"started_at"`
	NavigationType string `json:"navigation_type"`
	Referrer       string `json:"referrer"`
	TabSessionID   string `json:"tab_session_id"`
	Private        bool   `json:"private"`
	PageViewID     string `json:"page_view_id"`
	AppName        string `json:"app_name"`
	BundleID       string `json:"bundle_id"`
	WindowTitle    string `json:"window_title"`
	At             string `json:"at"`
	EndedAt        string `json:"ended_at"`
	Reason         string `json:"reason"`
}

var (
	navigationTypes = map[string]bool{"load": true, "spa": true, "reload": true, "back_forward": true}
	endReasons      = map[string]bool{"tab_switch": true, "window_blur": true, "app_switch": true, "window_change": true,
		"idle": true, "paused": true, "navigation": true, "tab_closed": true, "unknown": true}
)

func (s *Server) handleEvents(r *http.Request) (any, error) {
	var batch struct {
		DeviceID uuid.UUID   `json:"device_id"`
		Events   []wireEvent `json:"events"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, maxEventBody)).Decode(&batch); err != nil {
		return nil, badRequest("invalid JSON body: " + err.Error())
	}
	if batch.DeviceID == uuid.Nil {
		return nil, badRequest("missing device_id")
	}
	if len(batch.Events) > maxEventsPerPost {
		return nil, badRequest("too many events in one batch")
	}
	events, dropped := parseEvents(batch.Events)
	res, err := s.store.ApplyEvents(r.Context(), batch.DeviceID, events)
	if err != nil {
		return nil, err
	}
	accepted := 0
	for typ, n := range res.Accepted {
		accepted += n
		s.metrics.EventsIngested.WithLabelValues(typ).Add(float64(n))
	}
	for typ, n := range res.Dropped {
		dropped[typ] += n
	}
	total := 0
	for typ, n := range dropped {
		total += n
		s.metrics.EventsDropped.WithLabelValues(typ).Add(float64(n))
	}
	return map[string]int{"accepted": accepted, "dropped": total}, nil
}

func parseEvents(wire []wireEvent) (store.Events, map[string]int) {
	var ev store.Events
	dropped := map[string]int{}
	for _, e := range wire {
		ok := false
		switch e.Type {
		case store.EventPageView:
			ok = keep(&ev.PageViews, e, parsePageView)
		case store.EventSpanStart:
			ok = keep(&ev.SpanStarts, e, parseSpanStart)
		case store.EventSpanHeartbeat:
			ok = keep(&ev.Heartbeats, e, func(e wireEvent) (store.SpanHeartbeatEvent, bool) {
				hb := store.SpanHeartbeatEvent{ID: parseUUID(e.ID), At: parseTime(e.At)}
				return hb, hb.ID != uuid.Nil && !hb.At.IsZero()
			})
		case store.EventSpanEnd:
			ok = keep(&ev.SpanEnds, e, func(e wireEvent) (store.SpanEndEvent, bool) {
				if !endReasons[e.Reason] {
					e.Reason = "unknown"
				}
				end := store.SpanEndEvent{ID: parseUUID(e.ID), EndedAt: parseTime(e.EndedAt), Reason: e.Reason}
				return end, end.ID != uuid.Nil && !end.EndedAt.IsZero()
			})
		default:
			e.Type = "unknown"
		}
		if !ok {
			dropped[e.Type]++
		}
	}
	return ev, dropped
}

func keep[T any](into *[]T, e wireEvent, parse func(wireEvent) (T, bool)) bool {
	parsed, ok := parse(e)
	if ok {
		*into = append(*into, parsed)
	}
	return ok
}

// parseSpanStart takes a browser span (page_view_id) or a desktop one
// (app_name). Both or neither is malformed.
func parseSpanStart(e wireEvent) (store.SpanStartEvent, bool) {
	id, pv, at := parseUUID(e.ID), parseUUID(e.PageViewID), parseTime(e.StartedAt)
	app := truncate(e.AppName, maxAppChars)
	if id == uuid.Nil || at.IsZero() || (pv == uuid.Nil) == (app == "") {
		return store.SpanStartEvent{}, false
	}
	if app == "" {
		return store.SpanStartEvent{ID: id, PageViewID: pv, StartedAt: at}, true
	}
	return store.SpanStartEvent{ID: id, StartedAt: at, AppName: app,
		BundleID: truncate(e.BundleID, maxAppChars), WindowTitle: truncate(e.WindowTitle, maxTitleChars)}, true
}

func truncate(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	return string([]rune(s)[:max])
}

func parsePageView(e wireEvent) (store.PageViewEvent, bool) {
	id, at := parseUUID(e.ID), parseTime(e.StartedAt)
	key, ok := urlKey(e.URL)
	if id == uuid.Nil || at.IsZero() || !ok || !navigationTypes[e.NavigationType] {
		return store.PageViewEvent{}, false
	}
	pv := store.PageViewEvent{ID: id, URL: key, StartedAt: at, NavigationType: e.NavigationType,
		TabSessionID: e.TabSessionID, Private: e.Private}
	if !e.Private {
		pv.Title = e.Title
	}
	if ref, ok := urlKey(e.Referrer); ok {
		pv.Referrer = &ref
	}
	return pv, true
}

func urlKey(raw string) (store.URLKey, bool) {
	normalized, host, err := urlnorm.Normalize(raw)
	if err != nil {
		return store.URLKey{}, false
	}
	return store.URLKey{Hash: urlnorm.Hash(normalized), Normalized: normalized, Host: host}, true
}

func parseUUID(s string) uuid.UUID {
	id, err := uuid.Parse(s)
	if err != nil {
		return uuid.Nil
	}
	return id
}

func parseTime(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}
