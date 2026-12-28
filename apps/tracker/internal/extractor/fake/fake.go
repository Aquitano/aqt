// Package fake is the extractor the tests register: it reads <title> and
// the visible text of any example.com page, and misbehaves on request so
// the worker's failure paths can be exercised.
package fake

import (
	"net/url"
	"strings"

	"github.com/andybalholm/cascadia"
	"golang.org/x/net/html"

	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/dom"
)

const Name = "fake"

type Data struct {
	Title string `json:"title"`
	Words int    `json:"words"`
}

func New(maxBytes int) extractor.Extractor {
	return extractor.Extractor{Extract: extract, Rule: extractor.Rule{
		Extractor: Name,
		Version:   1,
		Hosts:     []string{"example.com", "*.example.com"},
		PathRegex: "^/",
		QueryKeys: []string{"id"},
		MaxBytes:  maxBytes,
	}}
}

var (
	titleTag = cascadia.MustCompile("title")
	bodyTag  = cascadia.MustCompile("body")
)

func extract(doc *html.Node, pageURL *url.URL) (extractor.Record, error) {
	// No HTML parser lets NUL through, but an extractor reading JSON embedded
	// in the page can return one; `\0` in the page stands in for it.
	read := func(tag cascadia.Selector) string {
		return strings.ReplaceAll(dom.Text(tag.MatchFirst(doc)), `\0`, "\x00")
	}
	title, text := read(titleTag), read(bodyTag)
	switch title {
	case "":
		return extractor.Record{}, extractor.ErrNoMatch
	case "panic":
		panic("fake extractor asked to panic")
	}
	canonical := &url.URL{Scheme: pageURL.Scheme, Host: pageURL.Host, Path: pageURL.Path}
	return extractor.Record{
		CanonicalURL: canonical.String(),
		Title:        title,
		SearchText:   text,
		Data:         Data{Title: title, Words: len(strings.Fields(text))},
	}, nil
}
