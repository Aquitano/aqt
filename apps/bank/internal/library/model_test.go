package library

import (
	"strings"
	"testing"
)

func TestBatchChecksEveryProvenance(t *testing.T) {
	bad := Provenance{RawInput: -1}
	for name, batch := range map[string]ImportBatch{
		"item":     {Items: []Item{{Provenance: bad}}},
		"evidence": {Activity: []Activity{{Evidence: []Provenance{bad}}}},
		"snapshot": {Collections: []Collection{{}, {Snapshot: &Snapshot{Provenance: bad}}}},
		"file":     {Files: []File{{Provenance: bad}}},
		"page":     {Pages: []Page{{Provenance: bad}}},
	} {
		batch.Version = 1
		if err := batch.Validate(); err == nil || !strings.Contains(err.Error(), "provenance") {
			t.Errorf("%s: %v", name, err)
		}
	}
}
