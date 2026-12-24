package ingest

import (
	"encoding/csv"
	"errors"
	"io"
	"iter"
	"strings"
	"time"
)

// Columns finds a CSV export's columns by name. Names match on their ASCII
// letters and digits in any case, so "Conversation ID" is "conversationid" and
// a byte order mark before the first name does not hide it.
type Columns map[string]int

func ReadColumns(header []string) Columns {
	columns := Columns{}
	for i, name := range header {
		columns[strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
				return r
			}
			return -1
		}, strings.ToLower(name))] = i
	}
	return columns
}

func (c Columns) Has(name string) bool {
	_, ok := c[name]
	return ok
}

// Get is the first of the named columns that row fills, trimmed.
func (c Columns) Get(row []string, names ...string) string {
	for _, name := range names {
		if i, ok := c[name]; ok && i < len(row) {
			if value := strings.TrimSpace(row[i]); value != "" {
				return value
			}
		}
	}
	return ""
}

// ReadTable reads a CSV whose first row names its columns.
func ReadTable(r *csv.Reader) (Columns, iter.Seq2[[]string, error], error) {
	header, err := r.Read()
	if err != nil {
		return nil, nil, err
	}
	return ReadColumns(header), func(yield func([]string, error) bool) {
		for {
			row, err := r.Read()
			if errors.Is(err, io.EOF) || !yield(row, err) || err != nil {
				return
			}
		}
	}, nil
}

// LenientCSV reads the CSV of exporters that leave quotes bare and rows short.
func LenientCSV(r io.Reader) *csv.Reader {
	cr := csv.NewReader(r)
	cr.LazyQuotes = true
	cr.FieldsPerRecord = -1
	return cr
}

// ParseTime reads s in the first layout that fits, or returns the zero time.
func ParseTime(s string, layouts ...string) time.Time {
	for _, layout := range layouts {
		if t, err := time.Parse(layout, strings.TrimSpace(s)); err == nil {
			return t
		}
	}
	return time.Time{}
}
