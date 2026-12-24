package atomicfile

import "golang.org/x/sys/windows"

// Rename moves a file or directory, replacing a file already there, and
// returns once the move is on disk.
func Rename(from, to string) error {
	source, err := windows.UTF16PtrFromString(from)
	if err != nil {
		return err
	}
	target, err := windows.UTF16PtrFromString(to)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(source, target, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}

// SyncDir does nothing: Windows cannot sync a directory handle.
func SyncDir(string) error { return nil }
