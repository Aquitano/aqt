// Package extractortest is the plumbing the site extractors' tests share.
package extractortest

import (
	"errors"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
)

func Fixture(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// Read extracts the record of a page and its site-specific data.
func Read[D any](t *testing.T, e extractor.Extractor, raw []byte, pageURL string) (extractor.Record, D) {
	t.Helper()
	rec, err := e.Read(raw, parse(t, pageURL))
	if err != nil {
		t.Fatal(err)
	}
	data, ok := rec.Data.(D)
	if !ok {
		t.Fatalf("record data is %T, want %T", rec.Data, data)
	}
	return rec, data
}

func Fails(t *testing.T, e extractor.Extractor, raw []byte, pageURL string, want error) {
	t.Helper()
	if _, err := e.Read(raw, parse(t, pageURL)); !errors.Is(err, want) {
		t.Errorf("%s: err = %v, want %v", pageURL, err, want)
	}
}

// Matches checks which URLs a rule captures. The extension is what applies the
// rule, in rules.ts; this follows it, for patterns both regex engines read alike.
func Matches(t *testing.T, r extractor.Rule, cases map[string]bool) {
	t.Helper()
	for raw, want := range cases {
		u := parse(t, raw)
		host := slices.ContainsFunc(r.Hosts, func(h string) bool {
			return h == u.Hostname() || (strings.HasPrefix(h, "*.") && strings.HasSuffix(u.Hostname(), h[1:]))
		})
		excluded := r.ExcludePathRegex != "" && regexp.MustCompile(r.ExcludePathRegex).MatchString(u.Path)
		if got := host && !excluded && regexp.MustCompile(r.PathRegex).MatchString(u.Path); got != want {
			t.Errorf("%s: matched %v, want %v", raw, got, want)
		}
	}
}

func parse(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}
