// Package article is the fallback extractor: it matches every host and
// keeps whatever readable prose readability finds on the page.
package article

import (
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	readability "codeberg.org/readeck/go-readability/v2"
	"github.com/andybalholm/cascadia"
	"golang.org/x/net/html"
	"golang.org/x/text/unicode/norm"

	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/dom"
)

// A page whose readable text is shorter than this is a nav bar, a cookie
// banner or a login wall, not something that was read.
const minTextLength = 200

type Data struct {
	Title     string `json:"title"`
	Byline    string `json:"byline"`
	SiteName  string `json:"site_name"`
	Excerpt   string `json:"excerpt"`
	Published string `json:"published"`
	Language  string `json:"language"`
	Text      string `json:"text"`
	WordCount int    `json:"word_count"`
}

// The rule dwells far longer than a site extractor's: thirty seconds on a page
// is the signal that it was read rather than bounced off.
var Extractor = extractor.Extractor{Extract: extract, Rule: extractor.Rule{
	Extractor: "article",
	Version:   2,
	Hosts:     []string{"*"},
	DwellMS:   30000,
}}

func extract(doc *html.Node, pageURL *url.URL) (extractor.Record, error) {
	canonical := canonicalURL(doc, pageURL)
	normalizeText(doc)
	art, err := readability.FromDocument(doc, pageURL)
	if err != nil {
		return extractor.Record{}, err
	}
	if art.Node == nil {
		return extractor.Record{}, extractor.ErrNoMatch
	}
	var rendered strings.Builder
	if err := art.RenderText(&rendered); err != nil {
		return extractor.Record{}, err
	}
	text := normalizeWhitespace(rendered.String())
	if utf8.RuneCountInString(text) < minTextLength {
		return extractor.Record{}, extractor.ErrNoMatch
	}

	data := Data{
		Title:     strings.TrimSpace(art.Title()),
		Byline:    strings.TrimSpace(art.Byline()),
		SiteName:  strings.TrimSpace(art.SiteName()),
		Excerpt:   strings.TrimSpace(art.Excerpt()),
		Published: publishedDate(art),
		Language:  strings.TrimSpace(art.Language()),
		Text:      text,
		WordCount: len(strings.Fields(text)),
	}
	return extractor.Record{
		CanonicalURL: canonical,
		Title:        data.Title,
		SearchText: strings.TrimSpace(strings.Join(
			[]string{data.Title, data.Byline, data.SiteName, data.Text}, "\n")),
		Data: data,
	}, nil
}

// normalizeText drops soft hyphens and composes accents, so that a search for
// a word finds it however the page encodes it.
func normalizeText(doc *html.Node) {
	clean := func(s string) string { return norm.NFC.String(strings.ReplaceAll(s, "\u00ad", "")) }
	for n := range doc.Descendants() {
		if n.Type == html.TextNode {
			n.Data = clean(n.Data)
		}
		for i := range n.Attr {
			n.Attr[i].Val = clean(n.Attr[i].Val)
		}
	}
}

func publishedDate(art readability.Article) string {
	published, err := art.PublishedTime()
	if err != nil {
		return ""
	}
	return published.Format(time.DateOnly)
}

var (
	horizontalSpace = regexp.MustCompile(`[ \t]+`)
	spacedNewline   = regexp.MustCompile(` ?\n ?`)
	blankLines      = regexp.MustCompile(`\n{3,}`)
)

func normalizeWhitespace(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = horizontalSpace.ReplaceAllString(s, " ")
	s = spacedNewline.ReplaceAllString(s, "\n")
	s = blankLines.ReplaceAllString(s, "\n\n")
	return strings.TrimSpace(s)
}

var canonicalLink = cascadia.MustCompile("link[rel=canonical i]")

// canonicalURL trusts <link rel=canonical> only when it names an article on
// the page's own site. Records are keyed on it, and some sites point every
// article's canonical at their homepage, which would merge them all into one.
func canonicalURL(doc *html.Node, pageURL *url.URL) string {
	if link := canonicalLink.MatchFirst(doc); link != nil {
		u, err := url.Parse(strings.TrimSpace(dom.Attr(link, "href")))
		if err == nil && u.IsAbs() && siteHost(u) == siteHost(pageURL) && u.Path != "" && u.Path != "/" {
			return u.String()
		}
	}
	return pageURL.String()
}

func siteHost(u *url.URL) string {
	return strings.TrimPrefix(strings.ToLower(u.Hostname()), "www.")
}
