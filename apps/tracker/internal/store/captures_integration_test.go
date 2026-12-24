package store_test

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aquitano/aqt/apps/tracker/internal/store"
	"github.com/aquitano/aqt/apps/tracker/internal/storetest"
)

func TestLatestCaptureHashPicksThePagesNewestCapture(t *testing.T) {
	st := storetest.New(t)
	ctx := context.Background()
	page := urlKey(t, "https://x.com/aquitano/status/1")
	device := uuid.Must(uuid.NewV7())
	capture := func(html string, at time.Time) []byte {
		t.Helper()
		pv := uuid.Must(uuid.NewV7())
		apply(t, st, device, store.Events{PageViews: []store.PageViewEvent{
			{ID: pv, URL: page, StartedAt: at, NavigationType: "load"}}})
		return insertCapture(t, st, device, pv, page, html, at)
	}
	now := time.Now()
	newer := capture("<p>with replies</p>", now)
	capture("<p>first</p>", now.Add(-time.Hour))

	got, err := st.LatestCaptureHash(ctx, urlKey(t, "https://x.com/aquitano/status/1?utm_source=share").Hash)
	if err != nil || !bytes.Equal(got, newer) {
		t.Errorf("latest capture = %x (%v), want %x", got, err, newer)
	}
	if _, err := st.LatestCaptureHash(ctx, urlKey(t, "https://x.com/aquitano/status/2").Hash); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("uncaptured page: err = %v, want ErrNotFound", err)
	}
}
