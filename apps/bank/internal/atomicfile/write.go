// Package atomicfile puts files in place so that a crash leaves the old state or
// the new one: credential files with owner-only access, and durable renames.
package atomicfile

import (
	"errors"
	"io"
	"os"
	"path/filepath"

	"github.com/natefinch/atomic"
)

func Write(path string, reader io.Reader) error {
	// Tighten the old file before atomic.WriteFile copies its mode to the new
	// file, so fresh credentials are never installed with broader permissions.
	if err := os.Chmod(path, 0o600); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// New files start at 0600. The library fsyncs their contents, but the
	// containing directory still needs syncing after replacement.
	if err := atomic.WriteFile(path, reader); err != nil {
		return err
	}
	return SyncDir(filepath.Dir(path))
}
