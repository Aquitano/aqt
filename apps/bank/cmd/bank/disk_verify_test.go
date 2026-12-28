package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/aquitano/aqt/apps/bank/internal/client"
	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
	"github.com/aquitano/aqt/apps/bank/internal/disks/rehash"
	"github.com/aquitano/aqt/apps/bank/internal/server"
	"github.com/aquitano/aqt/apps/bank/internal/storetest"
)

func TestVerifyRequiresExplicitScope(t *testing.T) {
	for _, under := range []string{"/files/../other", "/files//other", `/files\child`} {
		if _, _, _, err := verificationScope(under, "id", nil); err == nil {
			t.Fatalf("accepted %s", under)
		}
	}
	if _, _, _, err := verificationScope("/files", "", nil); err == nil {
		t.Fatal("accepted unscoped relative path")
	}
}

func TestVerifyJSONReportsUnknownAndIncompleteSelections(t *testing.T) {
	st, _ := storetest.NewNamed(t)
	bank := client.InProcess(server.New(st, nil, t.TempDir(), nil).LocalHandler())
	const volume = "00000000-0000-0000-0000-000000000001"
	var out bytes.Buffer
	if err := writeVerification(t.Context(), bank, volume, "/unknown", disk.Volume{}, true, &out); err == nil {
		t.Fatal("unknown scope succeeded")
	}
	dec := json.NewDecoder(&out)
	var entry rehash.Result
	var summary rehash.Summary
	if err := dec.Decode(&entry); err != nil {
		t.Fatal(err)
	}
	if err := dec.Decode(&summary); err != nil {
		t.Fatal(err)
	}
	if entry.Status != "unknown" || summary.Type != "summary" || !summary.Complete || summary.Unknown != 1 {
		t.Fatalf("%+v, %+v", entry, summary)
	}
	out.Reset()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := writeVerification(ctx, bank, volume, "/unknown", disk.Volume{}, true, &out); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation: %v", err)
	}
	if err := json.Unmarshal(out.Bytes(), &summary); err != nil {
		t.Fatal(err)
	}
	if summary.Type != "summary" || summary.Complete {
		t.Fatalf("%+v", summary)
	}
}
