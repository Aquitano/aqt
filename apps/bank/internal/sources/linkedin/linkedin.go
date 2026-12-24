// Package linkedin imports messages.csv from the official LinkedIn data
// export ("Get a copy of your data"), given as the csv, the export zip, or an
// unpacked export directory.
package linkedin

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"strings"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/fieldhash"
	"github.com/aquitano/aqt/apps/bank/internal/ingest"
)

type Source struct{}

type Options struct{}

func (Source) Kind() string { return "linkedin" }

func (Source) Parse(_ context.Context, raw ingest.Raw, _ Options, out ingest.Emitter) error {
	msgs, err := readMessages(raw)
	if err != nil {
		return err
	}
	for _, m := range msgs {
		if m.Body == "" && m.Subject == "" {
			out.Issue(ingest.Issuef(ingest.Skipped, "%s: no subject and no content", m.Locator))
			continue
		}
		if err := out.Message(m); err != nil {
			return err
		}
	}
	return nil
}

func externalID(conversation, from, body string, sentAt time.Time) string {
	var date string
	if !sentAt.IsZero() {
		date = sentAt.UTC().Format(time.RFC3339)
	}
	return fieldhash.Hex(conversation, date, from, body)
}

// readMessages parses messages.csv out of the export zip or the CSV itself.
func readMessages(raw ingest.Raw) ([]ingest.Message, error) {
	exp, err := ingest.OpenExport(raw)
	if err != nil {
		return nil, err
	}
	defer exp.Close()
	var f io.ReadCloser
	if exp.FS == nil {
		f, err = raw.Open()
	} else if name, findErr := findMessagesCSV(exp.FS); findErr != nil {
		err = fmt.Errorf("%s: %w", raw.Name, findErr)
	} else {
		f, err = exp.FS.Open(name)
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return parseCSV(f)
}

func findMessagesCSV(fsys fs.FS) (string, error) {
	if _, err := fs.Stat(fsys, "messages.csv"); err == nil {
		return "messages.csv", nil
	}
	found := ""
	err := fs.WalkDir(fsys, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			// An unreadable directory elsewhere in the export must not abort the search.
			if p == "." {
				return err
			}
			return nil
		}
		if d.IsDir() || !strings.EqualFold(path.Base(p), "messages.csv") {
			return nil
		}
		found = p
		return fs.SkipAll
	})
	if err == nil && found == "" {
		err = errors.New("no messages.csv in export")
	}
	return found, err
}

func parseCSV(r io.Reader) ([]ingest.Message, error) {
	columns, rows, err := ingest.ReadTable(ingest.LenientCSV(r))
	if err != nil {
		return nil, err
	}
	var out []ingest.Message
	for row, err := range rows {
		if err != nil {
			return nil, err
		}
		m := ingest.Message{
			Source:   "linkedin",
			ThreadID: columns.Get(row, "conversationid", "conversationtitle"),
			Sender:   columns.Get(row, "from"),
			Subject:  columns.Get(row, "subject"),
			Body:     columns.Get(row, "content"),
			SentAt:   parseDate(columns.Get(row, "date")),
			Locator:  fmt.Sprintf("row %d", len(out)+1),
		}
		m.ExternalID = externalID(columns.Get(row, "conversationid"), m.Sender, m.Body, m.SentAt)
		if to := columns.Get(row, "to"); to != "" {
			m.Recipients = []string{to}
		}
		// The title names a message that says something; it does not make one.
		if m.Subject == "" && m.Body != "" {
			m.Subject = columns.Get(row, "conversationtitle")
		}
		out = append(out, m)
	}
	return out, nil
}

// parseDate reads the abbreviation layout's wall clock as UTC, which is what
// LinkedIn writes. time.Parse would resolve any other abbreviation against the
// machine's zone when that zone knows it, making the instant, and the external
// id hashed from it, depend on where the import runs.
func parseDate(s string) time.Time {
	if t, err := time.Parse("2006-01-02 15:04:05 MST", s); err == nil {
		return time.Date(t.Year(), t.Month(), t.Day(), t.Hour(), t.Minute(), t.Second(), t.Nanosecond(), time.UTC)
	}
	return ingest.ParseTime(s, "2006-01-02 15:04:05", time.RFC3339)
}
