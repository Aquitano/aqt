package disk

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"lukechampine.com/blake3"
)

func TestHashOrdinaryConcurrentCalls(t *testing.T) {
	dir := t.TempDir()
	var wg sync.WaitGroup
	for i := range 8 {
		data, name := bytes.Repeat([]byte{byte(i)}, 4097+i), fmt.Sprintf("file-%d", i)
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
		wg.Go(func() {
			for range 3 {
				got, n, _, err := HashOrdinary(t.Context(), dir, name)
				if err != nil || got != blake3.Sum256(data) || n != int64(len(data)) {
					t.Errorf("hash %s: %x, %d bytes, %v", name, got, n, err)
				}
			}
		})
	}
	wg.Wait()
}
