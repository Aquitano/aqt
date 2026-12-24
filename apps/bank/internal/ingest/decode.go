package ingest

import (
	"encoding/json"
	"errors"
	"io"
)

// DecodeStrict reads the one JSON object r holds into v and refuses a field v
// does not have, so a misspelled option is an error instead of a default.
func DecodeStrict(r io.Reader, v any) error {
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		return err
	}
	if err := dec.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		return errors.New("expected one JSON object and nothing after it")
	}
	return nil
}
