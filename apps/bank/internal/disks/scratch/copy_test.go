package scratch

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/aquitano/aqt/apps/bank/internal/content"
	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
)

// opened writes data to a source file and opens it.
func opened(t *testing.T, data string) *os.File {
	t.Helper()
	path := filepath.Join(t.TempDir(), "image.png")
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
	f, err := disk.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

func TestCopyChecksHashLimitAndCancellation(t *testing.T) {
	hash := content.Sum([]byte("original"))
	w, err := New(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	copied, err := w.Copy(t.Context(), opened(t, "original"), hash, 100)
	if err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(copied); err != nil || string(data) != "original" {
		t.Fatalf("copy %q %v", data, err)
	}
	if _, err := w.Copy(t.Context(), opened(t, "original"), hash, 1); !errors.Is(err, ErrTooBig) {
		t.Fatalf("cap: %v", err)
	}
	if _, err := w.Copy(t.Context(), opened(t, "modified"), hash, 100); !errors.Is(err, ErrChanged) {
		t.Fatalf("changed: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := w.Copy(ctx, opened(t, "original"), hash, 100); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled: %v", err)
	}
	files, err := os.ReadDir(w.Path)
	if err != nil || len(files) != 2 {
		t.Fatalf("partial copies left behind: %v %v", files, err)
	}
}

func TestCopyReportsScratchFailures(t *testing.T) {
	w := &Workspace{Path: filepath.Join(t.TempDir(), "missing")}
	if _, err := w.Copy(t.Context(), opened(t, "content"), content.Sum([]byte("content")), 100); !errors.As(err, new(WriteError)) {
		t.Fatalf("scratch failure: %v", err)
	}
}

func TestRelativeWorkspaceProducesAbsoluteCopies(t *testing.T) {
	t.Chdir(t.TempDir())
	w, err := New(".", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	copied, err := w.Copy(t.Context(), opened(t, "content"), content.Sum([]byte("content")), 100)
	if err != nil || !filepath.IsAbs(copied) {
		t.Fatalf("copy path %q, %v; want an absolute one", copied, err)
	}
}
