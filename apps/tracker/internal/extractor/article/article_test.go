package article

import (
	"net/url"
	"strings"
	"testing"

	"golang.org/x/net/html"

	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/extractortest"
)

func TestExtractPost(t *testing.T) {
	rec, data := extractortest.Read[Data](t, Extractor, extractortest.Fixture(t, "post.html"),
		"https://notes.mercury.example/backpressure-is-a-product-decision?utm_source=rss")

	if data.Title != "Backpressure is a product decision" {
		t.Errorf("title = %q", data.Title)
	}
	if data.Byline != "Ida Ferreira" {
		t.Errorf("byline = %q", data.Byline)
	}
	if data.SiteName != "Mercury Notes" {
		t.Errorf("site name = %q", data.SiteName)
	}
	if data.Published != "2024-11-19" {
		t.Errorf("published = %q", data.Published)
	}
	if data.Language != "en" {
		t.Errorf("language = %q", data.Language)
	}
	if rec.CanonicalURL != "https://notes.mercury.example/backpressure-is-a-product-decision" {
		t.Errorf("canonical url = %q", rec.CanonicalURL)
	}
	if rec.Title != data.Title {
		t.Errorf("record title = %q, data title = %q", rec.Title, data.Title)
	}

	for _, boilerplate := range []string{
		"Accept all cookies", "Subscribe to the newsletter", "Related reading",
		"Privacy policy", "All rights reserved",
	} {
		if strings.Contains(data.Text, boilerplate) {
			t.Errorf("text keeps boilerplate %q", boilerplate)
		}
	}
	for _, paragraph := range []string{
		"Every queue I have ever added to a system",
		"The interesting question is never whether to apply backpressure.",
		"So write the limit down.",
	} {
		if !strings.Contains(data.Text, paragraph) {
			t.Errorf("text misses %q", paragraph)
		}
	}
	if data.WordCount < 300 || data.WordCount > 420 {
		t.Errorf("word count = %d, want the five paragraphs", data.WordCount)
	}
	if !strings.HasPrefix(rec.SearchText, "Backpressure is a product decision\nIda Ferreira\nMercury Notes\n") {
		t.Errorf("search text = %q", firstLines(rec.SearchText, 4))
	}
}

func TestExtractComposesAccentsAndDropsSoftHyphens(t *testing.T) {
	page := "<title>Die Renten\u00adreform im Cafe\u0301</title><article><p>" +
		strings.Repeat("Die Bundes\u00adregierung tagt im Cafe\u0301. ", 20) + "</p></article>"
	rec, _ := extractortest.Read[Data](t, Extractor, []byte(page), "https://news.example/rente")
	for _, want := range []string{"Die Rentenreform im Café", "Die Bundesregierung tagt im Café."} {
		if !strings.Contains(rec.SearchText, want) {
			t.Errorf("search text misses %q: %q", want, firstLines(rec.SearchText, 2))
		}
	}
}

func TestCanonicalURLOnlyNamesAnArticleOnTheSameSite(t *testing.T) {
	const page = "https://www.notes.mercury.example/backpressure-is-a-product-decision"
	pageURL, err := url.Parse(page)
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]string{
		"https://notes.mercury.example/2024/backpressure": "https://notes.mercury.example/2024/backpressure",
		"https://notes.mercury.example/":                  page,
		"https://notes.mercury.example":                   page,
		"https://syndication.example/backpressure":        page,
	}
	for href, want := range cases {
		doc, err := html.Parse(strings.NewReader(`<html><head><link rel="canonical" href="` + href + `"></head></html>`))
		if err != nil {
			t.Fatal(err)
		}
		if got := canonicalURL(doc, pageURL); got != want {
			t.Errorf("canonical %s on %s = %s, want %s", href, page, got, want)
		}
	}
}

func TestExtractShellNoMatch(t *testing.T) {
	extractortest.Fails(t, Extractor, extractortest.Fixture(t, "shell.html"), "https://app.meridian.example/dashboard", extractor.ErrNoMatch)
}

func firstLines(s string, n int) string {
	lines := strings.SplitN(s, "\n", n+1)
	if len(lines) > n {
		lines = lines[:n]
	}
	return strings.Join(lines, "\n")
}
