package disk

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/aquitano/aqt/apps/bank/internal/content"
)

var ErrNotOrdinary = errors.New("not an ordinary local file or directory")

// OpenOrdinary refuses links and placeholders in every component below root.
func OpenOrdinary(root, rel string) (*os.File, error) {
	if !filepath.IsLocal(rel) {
		return nil, ErrNotOrdinary
	}
	return openOrdinary(root, filepath.Clean(rel))
}

// HashOrdinary returns the digest of root/rel, how many bytes it read, and the
// file as it was opened before hashing, so a caller can recognize the same
// file, unwritten since, at another path.
func HashOrdinary(ctx context.Context, root, rel string) (content.Digest, int64, fs.FileInfo, error) {
	if err := ctx.Err(); err != nil {
		return content.Digest{}, 0, nil, err
	}
	f, err := OpenOrdinary(root, rel)
	if err != nil {
		return content.Digest{}, 0, nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return content.Digest{}, 0, nil, err
	}
	d, n, err := content.Hash(ctx, f)
	return d, n, info, err
}

// Folders checks that each folder of rel below root is an ordinary folder,
// not a link or junction that would send a move elsewhere. Without create it
// stops at the first missing folder; with create it makes the missing ones.
func Folders(root, rel string, create bool) error {
	if rel == "." {
		return nil
	}
	dir := root
	for part := range strings.SplitSeq(rel, string(filepath.Separator)) {
		dir = filepath.Join(dir, part)
		if create {
			if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
				return err
			}
		}
		info, err := os.Lstat(dir)
		if !create && errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode().Type() != fs.ModeDir {
			return fmt.Errorf("%s is not an ordinary folder", dir)
		}
	}
	return nil
}
