package store_test

import (
	"crypto/rand"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aquitano/aqt/apps/tracker/internal/store"
	"github.com/aquitano/aqt/apps/tracker/internal/storetest"
	"github.com/aquitano/aqt/packages/go/pgschema/pgschematest"
)

func TestResentPageViewUpdatesTitleButNeverClearsIt(t *testing.T) {
	st, dsn := storetest.NewNamed(t)
	key := urlKey(t, "https://github.com/uptrace/bun")
	device, id := uuid.Must(uuid.NewV7()), uuid.Must(uuid.NewV7())
	send := func(title string) {
		t.Helper()
		apply(t, st, device, store.Events{PageViews: []store.PageViewEvent{
			{ID: id, URL: key, Title: title, StartedAt: time.Now(), NavigationType: "load"}}})
	}
	titled := func() int64 {
		return pgschematest.QueryInt(t, dsn,
			"select count(*) from page_views where id = $1 and title = $2", id, "uptrace/bun: SQL-first Golang ORM")
	}
	send("")
	send("uptrace/bun: SQL-first Golang ORM")
	if titled() != 1 {
		t.Fatal("resent page view did not pick up its title")
	}
	send("")
	if titled() != 1 {
		t.Fatal("empty resend cleared the title")
	}
}

func TestAPageViewOfAURLPastTheBtreeRowLimitIsStored(t *testing.T) {
	st := storetest.New(t)
	// Random, so Postgres cannot compress the index entry under the limit.
	var query strings.Builder
	for range 150 {
		query.WriteString(rand.Text())
	}
	page := urlKey(t, "https://example.com/search?q="+query.String())
	apply(t, st, uuid.Must(uuid.NewV7()), store.Events{PageViews: []store.PageViewEvent{
		{ID: uuid.Must(uuid.NewV7()), URL: page, StartedAt: time.Now(), NavigationType: "load"}}})
}
