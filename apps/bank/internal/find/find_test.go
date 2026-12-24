package find

import (
	"errors"
	"testing"

	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/search"
)

func TestFindRejectsConflictingFilters(t *testing.T) {
	q, err := search.Parse("film", search.All)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range []search.Filters{{From: "alice", Kind: "movie"}, {Account: "owner", From: "alice"}, {Account: "owner", Kind: "message"}} {
		if _, err := Find(t.Context(), nil, q, f, 20, 0); !errors.Is(err, fail.ErrInvalid) {
			t.Errorf("filters %+v: %v, want them refused", f, err)
		}
	}
}
