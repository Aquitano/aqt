package scan

import (
	"context"

	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

// Catalogue is where a scan records what it finds: bank serve's API, called
// over HTTP from the machine with the disks or in process (Remote).
type Catalogue interface {
	ResolveVolume(ctx context.Context, mounted disk.Volume, forceID string, forceNew bool) (store.Volume, error)
	StartScan(ctx context.Context, v store.Volume, root string) (*remoteScan, error)
}
