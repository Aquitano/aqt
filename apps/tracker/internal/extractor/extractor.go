// Package extractor defines what a per-site extractor is and keeps the
// registry both the rules endpoint and the worker read.
package extractor

import (
	"bytes"
	"errors"
	"net/url"
	"slices"

	"golang.org/x/net/html"
)

type Rule struct {
	Extractor string   `json:"extractor"`
	Version   int      `json:"version"`
	Hosts     []string `json:"hosts"`
	PathRegex string   `json:"path_regex"`
	// ExcludePathRegex carves pages out of PathRegex, since RE2 has no
	// lookahead to say "any two segments but these".
	ExcludePathRegex string   `json:"exclude_path_regex"`
	QueryKeys        []string `json:"query_keys"`
	DwellMS          int      `json:"dwell_ms"`
	Recapture        string   `json:"recapture"`
	MaxBytes         int      `json:"max_bytes"`
}

type Record struct {
	CanonicalURL string
	Title        string
	SearchText   string
	Data         any
}

type Extractor struct {
	Rule    Rule
	Extract func(doc *html.Node, pageURL *url.URL) (Record, error)
}

// Read parses a captured page and extracts its record.
func (e Extractor) Read(raw []byte, pageURL *url.URL) (Record, error) {
	doc, err := html.Parse(bytes.NewReader(raw))
	if err != nil {
		return Record{}, err
	}
	return e.Extract(doc, pageURL)
}

// ErrNoMatch means the rule matched but the page held nothing to read: a
// login wall, an empty client-side shell. It is recorded and never retried.
var ErrNoMatch = errors.New("extractor: page has no readable content")

// ErrStale means the page state the extractor reads belongs to another URL:
// a single-page app navigated in place and left the previous page's embedded
// data in the DOM. Recorded and never retried, like ErrNoMatch.
var ErrStale = errors.New("extractor: page state belongs to another url")

const (
	DefaultDwellMS       = 5000
	DefaultMaxBytes      = 10 << 20
	RecaptureNever       = "never"
	RecaptureAfterChange = "after_change"
)

var registry []Extractor

// Register adds extractors with their rule's defaults filled in. Only init
// functions call it, so the registry needs no lock.
func Register(extractors ...Extractor) {
	for _, e := range extractors {
		e.Rule = e.Rule.withDefaults()
		registry = append(registry, e)
	}
}

func Lookup(name string) (Extractor, bool) {
	i := slices.IndexFunc(registry, func(e Extractor) bool { return e.Rule.Extractor == name })
	if i < 0 {
		return Extractor{}, false
	}
	return registry[i], true
}

func Rules() []Rule {
	rules := make([]Rule, 0, len(registry))
	for _, e := range registry {
		rules = append(rules, e.Rule)
	}
	return rules
}

func (r Rule) withDefaults() Rule {
	if r.DwellMS == 0 {
		r.DwellMS = DefaultDwellMS
	}
	if r.MaxBytes == 0 {
		r.MaxBytes = DefaultMaxBytes
	}
	if r.Recapture == "" {
		r.Recapture = RecaptureNever
	}
	if r.QueryKeys == nil {
		r.QueryKeys = []string{}
	}
	return r
}
