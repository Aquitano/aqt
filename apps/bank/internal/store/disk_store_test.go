package store_test

import (
	"errors"
	"testing"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/ref"
	"github.com/aquitano/aqt/apps/bank/internal/search"
	"github.com/aquitano/aqt/apps/bank/internal/store"
	"github.com/aquitano/aqt/apps/bank/internal/storetest"
)

func TestCatalogueSearchesAndResolves(t *testing.T) {
	st := storetest.New(t)
	q, err := search.Parse("report", search.All)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.RankEntries(t.Context(), q, 5); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SearchDiskTexts(t.Context(), store.SearchOptions{Query: "report", Limit: 5}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Modified(t.Context(), time.Unix(0, 0), time.Now(), 5); err != nil {
		t.Fatal(err)
	}
	absent, err := ref.ParseContent("content:0000000000000000")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.Content(t.Context(), absent); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a ref no content has: %v", err)
	}
}
