// status-photo.html and reply-quote.html are hand-written from the logged-in
// DOM, not captured; logged-out.html is real. See README.md.
package x

import (
	"bytes"
	"reflect"
	"strings"
	"testing"

	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor/extractortest"
)

func TestPlainStatus(t *testing.T) {
	rec, got := extractortest.Read[Data](t, Extractor, extractortest.Fixture(t, "status-photo.html"), "https://x.com/dexhorthy/status/1965203819281002523")
	want := Data{
		PostURL:      "https://x.com/dexhorthy/status/1965203819281002523",
		Images:       []Image{{URL: "https://pbs.twimg.com/media/Gabc123.jpg?name=orig", AltText: "Image"}},
		StatusID:     "1965203819281002523",
		AuthorHandle: "dexhorthy",
		AuthorName:   "Dex 🛠 Horthy",
		Text:         "Shipped the extractor 🚀 today.\nFixtures next.",
		PostedAt:     "2026-09-05T14:23:11Z",
		MediaCount:   1,
		Lang:         "en",
		Ancestors:    []Post{},
		Replies: []Post{{
			StatusID:     "1965209999999999999",
			AuthorHandle: "someone",
			AuthorName:   "Someone Else",
			Text:         "Congrats!",
			PostedAt:     "2026-09-05T15:01:00Z",
		}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("data\ngot  %+v\nwant %+v", got, want)
	}
	if rec.CanonicalURL != "https://x.com/dexhorthy/status/1965203819281002523" {
		t.Errorf("canonical url = %q", rec.CanonicalURL)
	}
	if rec.Title != "@dexhorthy: Shipped the extractor 🚀 today. Fixtures next." {
		t.Errorf("title = %q", rec.Title)
	}
	if rec.SearchText != "dexhorthy\nDex 🛠 Horthy\nShipped the extractor 🚀 today.\nFixtures next.\nsomeone\nSomeone Else\nCongrats!" {
		t.Errorf("search text = %q", rec.SearchText)
	}
}

func TestReplyWithQuote(t *testing.T) {
	_, got := extractortest.Read[Data](t, Extractor, extractortest.Fixture(t, "reply-quote.html"), "https://x.com/dexhorthy/status/1965203819281002524")
	want := Data{
		PostURL:         "https://x.com/dexhorthy/status/1965203819281002524",
		Images:          []Image{},
		StatusID:        "1965203819281002524",
		AuthorHandle:    "dexhorthy",
		AuthorName:      "Dex Horthy",
		Text:            "Nein — das Rendern ist das Problem.",
		PostedAt:        "2026-09-05T14:30:00Z",
		ReplyToStatusID: "1965100000000000001",
		QuotedStatusID:  "1965000000000000009",
		MediaCount:      1,
		Lang:            "de",
		Ancestors: []Post{{
			StatusID:     "1965100000000000001",
			AuthorHandle: "simonw",
			AuthorName:   "Simon Willison",
			Text:         "Scraping rendered DOM is mostly a parser problem.",
			PostedAt:     "2026-09-04T08:12:00Z",
		}},
		Replies: []Post{},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("data\ngot  %+v\nwant %+v", got, want)
	}
}

func TestLoggedOutPageHasNoMatch(t *testing.T) {
	extractortest.Fails(t, Extractor, extractortest.Fixture(t, "logged-out.html"), "https://x.com/jack/status/20", extractor.ErrNoMatch)
}

func TestMatchRule(t *testing.T) {
	extractortest.Matches(t, Extractor.Rule, map[string]bool{
		"https://x.com/dexhorthy/status/1965203819281002523":                true,
		"https://twitter.com/dexhorthy/status/1965203819281002523":          true,
		"https://mobile.x.com/dexhorthy/status/1965203819281002523/photo/1": true,
		"https://x.com/dexhorthy":                                           false,
		"https://x.com/i/lists/1965203819281002523":                         false,
		"https://example.com/dexhorthy/status/1965203819281002523":          false,
	})
}

func TestPhotoOnlyPostUsesPopulatedCopyAndKeepsImageMetadata(t *testing.T) {
	raw := []byte(`<article data-testid="tweet">
 <a href="/someone/status/99"><time datetime="2026-09-22T08:00:00Z"></time></a>
 <div role="link"><a href="/author/status/123"><time></time></a>
 <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/quoted.jpg" alt="Quoted image"></div></div>
 </article>
 <article data-testid="tweet"><a href="/author/status/123"><time></time></a></article>
 <article data-testid="tweet">
 <div data-testid="User-Name"><a href="/author">Author</a><a href="/author">@author</a></div>
 <a href="/author/status/123">September 22</a>
 <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/photo?format=jpg&amp;name=medium" alt="A blue house"></div>
 <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/second.jpg?name=small" alt=""></div>
 <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/second.jpg?name=large" alt=""></div>
 <div data-testid="tweetPhoto"><img src="data:image/png;base64,abc" alt="Placeholder"></div>
 <div role="link"><a href="/quoted/status/456"><time></time></a>
 <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/quoted.jpg" alt="Quoted image"></div></div>
 </article>`)
	const pageURL = "https://x.com/author/status/123/photo/1"
	rec, data := extractortest.Read[Data](t, Extractor, raw, pageURL)
	want := []Image{
		{URL: "https://pbs.twimg.com/media/photo?format=jpg&name=orig", AltText: "A blue house"},
		{URL: "https://pbs.twimg.com/media/second.jpg?name=orig", AltText: ""},
	}
	if !reflect.DeepEqual(data.Images, want) || data.Text != "" || data.PostURL != "https://x.com/author/status/123" || rec.CanonicalURL != data.PostURL {
		t.Fatalf("photo-only data = %+v", data)
	}
	if rec.Title != "@author: A blue house" || !strings.Contains(rec.SearchText, "A blue house") || strings.Contains(rec.SearchText, "Quoted image") {
		t.Fatalf("title = %q, search text = %q", rec.Title, rec.SearchText)
	}
	rec, _ = extractortest.Read[Data](t, Extractor, bytes.ReplaceAll(raw, []byte("A blue house"), []byte("Image")), pageURL)
	if rec.Title != "@author: Photo post" {
		t.Fatalf("title without descriptive alt text = %q", rec.Title)
	}
}
