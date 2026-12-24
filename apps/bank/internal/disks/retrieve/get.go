package retrieve

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aquitano/aqt/apps/bank/internal/disks/config"
	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
	"github.com/aquitano/aqt/apps/bank/internal/disks/scratch"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

type Result struct {
	Ref         string `json:"ref"`
	Blake3      string `json:"blake3"`
	Destination string `json:"destination"`
	EntryID     int64  `json:"entry_id"`
	VolumeID    string `json:"volume_id"`
	Source      string `json:"source"`
	Size        int64  `json:"size"`
}

func Get(ctx context.Context, content store.Retrieval, to string, known []store.Volume, mounted []disk.Volume, cfg config.Config) (Result, error) {
	destination, err := destinationPath(to)
	if err != nil {
		return Result{}, err
	}
	mounts, candidates, offline := selectCopies(content, known, mounted)
	for _, p := range candidates {
		if err := scratch.CheckVolume(mounts[p.VolumeID].Fingerprint, filepath.Dir(destination)); err != nil {
			return Result{}, fmt.Errorf("destination must be off the source volume: %w", err)
		}
	}
	if len(candidates) == 0 {
		return Result{}, unavailable(offline)
	}
	return copyCandidates(ctx, content, destination, candidates, offline, func(p store.Hit) (*os.File, error) {
		return openCopy(p, mounts[p.VolumeID], cfg)
	})
}

// unavailable says no catalogued copy can be read on this machine: the disks
// that hold one are detached, or every attached copy is missing.
func unavailable(offline []string) error {
	if len(offline) == 0 {
		return errors.New("no usable online copy; rescan a known volume to refresh missing or changed files")
	}
	return errors.New("no usable online copy; connect known volume(s): " + strings.Join(offline, ", "))
}

// selectCopies answers where a content can be read on this machine now: the
// present copies on attached disks with their mounts, and the names of the
// detached disks that hold the others.
func selectCopies(content store.Retrieval, known []store.Volume, mounted []disk.Volume) (map[string]disk.Volume, []store.Hit, []string) {
	mounts := map[string]disk.Volume{}
	for _, m := range mounted {
		if v := store.MatchMountedVolume(m.Fingerprint, known); v != nil {
			mounts[v.ID] = m
		}
	}
	var candidates []store.Hit
	var offline []string
	for _, p := range content.Places {
		_, online := mounts[p.VolumeID]
		if name := fmt.Sprintf("%q (%s)", p.Volume, p.VolumeID); !online && !slices.Contains(offline, name) {
			offline = append(offline, name)
		}
		if online && !p.Missing {
			candidates = append(candidates, p)
		}
	}
	return mounts, candidates, offline
}

func openCopy(p store.Hit, mount disk.Volume, cfg config.Config) (*os.File, error) {
	if cfg.Rules(p.VolumeID, mount.Label).SkipContent(p.Path) {
		return nil, errors.New("excluded by current rules")
	}
	f, err := disk.OpenOrdinary(mount.Root, filepath.FromSlash(strings.TrimPrefix(p.Path, "/")))
	if err == nil && !disk.Present(mount) {
		return nil, errors.Join(errors.New("source volume identity changed"), f.Close())
	}
	return f, err
}

func copyCandidates(ctx context.Context, content store.Retrieval, destination string, candidates []store.Hit, offline []string, open func(store.Hit) (*os.File, error)) (result Result, err error) {
	if err := ctx.Err(); err != nil {
		return result, err
	}
	// Staging beside the destination keeps publication on one filesystem.
	// The configured scratch directory could require a second full-file copy.
	dir, err := os.MkdirTemp(filepath.Dir(destination), ".bank-get-*")
	if err != nil {
		return result, fmt.Errorf("destination: %w", err)
	}
	defer func() { err = errors.Join(err, os.RemoveAll(dir)) }()
	w := &scratch.Workspace{Path: dir}
	var failures []error
	for _, p := range candidates {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		f, copyErr := open(p)
		var copied string
		if copyErr == nil {
			copied, copyErr = w.Copy(ctx, f, content.Digest, max(1, content.Size))
			copyErr = errors.Join(copyErr, f.Close())
		}
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		if copyErr != nil {
			if errors.As(copyErr, new(scratch.WriteError)) {
				return result, copyErr
			}
			failures = append(failures, fmt.Errorf("%s on %q: %w", p.Path, p.Volume, copyErr))
			continue
		}
		if err := disk.Move(copied, destination); err != nil {
			return result, fmt.Errorf("destination: %w", err)
		}
		return Result{Ref: content.Ref, Blake3: hex.EncodeToString(content.Digest[:]), Destination: destination,
			EntryID: p.ID, VolumeID: p.VolumeID, Source: p.Path, Size: content.Size}, nil
	}
	return result, errors.Join(unavailable(offline), errors.Join(failures...))
}

func destinationPath(to string) (string, error) {
	if to == "" {
		return "", errors.New("get needs --to <new-file>")
	}
	abs, err := filepath.Abs(to)
	if err != nil {
		return "", err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(abs))
	if err != nil {
		return "", fmt.Errorf("destination directory: %w", err)
	}
	info, err := os.Stat(parent)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errors.New("destination parent is not a directory")
	}
	path := filepath.Join(parent, filepath.Base(abs))
	if _, err := os.Lstat(path); err == nil {
		return "", fmt.Errorf("destination exists: %w", os.ErrExist)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("destination: %w", err)
	}
	return path, nil
}
