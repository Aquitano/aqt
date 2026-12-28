// Package importtest runs sources through the real importer against a test
// database, so a source's tests see what an import stores.
package importtest

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/aquitano/aqt/apps/bank/internal/blob"
	"github.com/aquitano/aqt/apps/bank/internal/importer"
	"github.com/aquitano/aqt/apps/bank/internal/ingest"
	"github.com/aquitano/aqt/apps/bank/internal/library"
	"github.com/aquitano/aqt/apps/bank/internal/store"
	"github.com/aquitano/aqt/apps/bank/internal/storetest"
)

// Target is an archive on a database of its own with the given kinds.
func Target(t *testing.T, kinds ...importer.Kind) importer.Target {
	t.Helper()
	st := storetest.New(t)
	return On(t, st, kinds...)
}

// On is Target on an existing store.
func On(t *testing.T, st *store.Store, kinds ...importer.Kind) importer.Target {
	t.Helper()
	blobs, err := blob.New(filepath.Join(t.TempDir(), "blobs"))
	if err != nil {
		t.Fatal(err)
	}
	return importer.Target{Store: st, Blobs: blobs, Kinds: kinds}
}

// Import imports a file or directory the way the CLI does, with options as
// JSON, and returns the raw input with its report and the import's error.
func Import(t *testing.T, target importer.Target, kind, path string, options any) (store.RawInput, error) {
	t.Helper()
	raw, err := json.Marshal(options)
	if err != nil {
		t.Fatal(err)
	}
	if options == nil {
		raw = nil
	}
	name, r, err := importer.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	return importer.Import(context.Background(), target, kind, name, r, raw)
}

// MustImport is Import that fails the test on an error.
func MustImport(t *testing.T, target importer.Target, kind, path string, options any) store.RawInput {
	t.Helper()
	got, err := Import(t, target, kind, path, options)
	if err != nil {
		t.Fatalf("import %s %s: %v", kind, path, err)
	}
	return got
}

// Write puts a file under dir, with the directories its name needs, and returns
// its path.
func Write(t *testing.T, dir, name, content string) string {
	t.Helper()
	path := filepath.Join(dir, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// Zip writes an export zip under dir and returns its path.
func Zip(t *testing.T, dir, name string, files map[string]string) string {
	t.Helper()
	var raw bytes.Buffer
	zw := zip.NewWriter(&raw)
	for name, content := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(w, content); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return Write(t, dir, name, raw.String())
}

// Recorder is an Emitter that keeps what a source emits.
type Recorder struct {
	Messages []ingest.Message
	Batch    library.ImportBatch
	Issues   []ingest.Issue
}

func (r *Recorder) Message(m ingest.Message) error {
	r.Messages = append(r.Messages, m)
	return nil
}

func (r *Recorder) Library(b library.ImportBatch) error {
	r.Batch = b
	return nil
}

func (r *Recorder) Pages(ingest.Pages) error { return nil }
func (r *Recorder) Issue(i ingest.Issue)     { r.Issues = append(r.Issues, i) }

// Count is the number of issues of one kind.
func (r *Recorder) Count(kind ingest.IssueKind) int {
	n := 0
	for _, i := range r.Issues {
		if i.Kind == kind {
			n++
		}
	}
	return n
}

// Parse runs a source on the file at path and stores nothing.
func Parse[O any](src ingest.Source[O], path string, opts O) (*Recorder, error) {
	if n, ok := any(&opts).(ingest.Normalizer); ok {
		if err := n.Normalize(); err != nil {
			return nil, err
		}
	}
	out := &Recorder{}
	return out, src.Parse(context.Background(), ingest.Raw{Name: filepath.Base(path), Path: path}, opts, out)
}
