package media

import (
	"cmp"
	"context"
	"fmt"

	"github.com/aquitano/aqt/apps/bank/internal/ingest"
	"github.com/aquitano/aqt/apps/bank/internal/library"
)

// Input is one file read out of an input, kept with the name it had there.
type Input struct {
	Name  string `json:"name"`
	Bytes []byte `json:"bytes"`
}

func provenance(name, locator string, args ...any) library.Provenance {
	return library.Provenance{Locator: name + ": " + fmt.Sprintf(locator, args...)}
}

// Bundle reads a versioned JSON library bundle. The files it names must
// already be in the blob store; pages go through Markdown instead.
type Bundle struct{}

type BundleOptions struct{}

func (Bundle) Kind() string { return "library" }

func (Bundle) Parse(_ context.Context, raw ingest.Raw, _ BundleOptions, out ingest.Emitter) error {
	f, err := raw.Open()
	if err != nil {
		return err
	}
	defer f.Close()
	batch := library.ImportBatch{Version: 1}
	if err := ingest.DecodeStrict(f, &batch); err != nil {
		return fmt.Errorf("library bundle: %w", err)
	}
	if len(batch.Pages) > 0 {
		return fmt.Errorf("Markdown pages require a checked publication; use bank library index or the pages/publication interface")
	}
	for p := range batch.Provenances() {
		p.Locator = cmp.Or(p.Locator, raw.Name+": library bundle")
	}
	return out.Library(batch)
}
