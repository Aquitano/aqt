//go:build !windows

package atomicfile

import (
	"errors"
	"os"
	"path/filepath"
)

// Rename moves a file or directory, replacing a file already there, and
// returns once the move is on disk.
func Rename(from, to string) error {
	if err := os.Rename(from, to); err != nil {
		return err
	}
	return SyncDir(filepath.Dir(to))
}

// SyncDir makes the entries created in dir durable.
func SyncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	return errors.Join(d.Sync(), d.Close())
}
