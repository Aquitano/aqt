package media

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/fieldhash"
)

// watch is one watch event, normalized out of whichever export format carried
// it. VideoID is empty for a video the export no longer names — removed,
// private, or watched signed out — which is still a record worth keeping even
// though only its title survived.
type watch struct {
	VideoID   string
	Title     string
	URL       string
	Channel   string
	WatchedAt time.Time
}

// entry is one record of watch-history.json. Nearly everything is optional in
// practice: ads carry no subtitles, removed videos carry no titleUrl, and
// older records carry no details.
type entry struct {
	Title     string `json:"title"`
	TitleURL  string `json:"titleUrl"`
	Subtitles []struct {
		Name string `json:"name"`
	} `json:"subtitles"`
	Time    string `json:"time"`
	Details []struct {
		Name string `json:"name"`
	} `json:"details"`
}

// adDetail is how Google marks an advertisement impression. Ads are logged in
// the same history as watched videos but are not something the owner chose to
// watch, so they are dropped instead of archived.
const adDetail = "From Google Ads"

// watchedPrefix is how the export phrases a watch. It is written in the
// account's language, so a non-English export keeps the prefix in the title —
// a slightly noisier subject, never a wrong one.
const watchedPrefix = "Watched "

// watchDigest names a watch by its video, or by its title where the export no
// longer names the video, and the second it was watched. Whole seconds, because
// Takeout has changed the precision it writes. The wall clock and not the
// instant, because the HTML export's zone abbreviation resolves against the
// importing machine's zone and the same file must yield the same ids anywhere.
func watchDigest(w watch, seen map[string]int) string {
	return fieldhash.Numbered(seen, cmp.Or(w.VideoID, w.Title), w.WatchedAt.Format("2006-01-02T15:04:05"))
}

// parseJSON reads watch-history.json, one array of activity records. Ads are
// counted apart from records that carried nothing usable, so a deliberate drop
// never looks like a parse failure.
//
// A field in an unexpected shape costs that field, never the export: Takeout
// documents details and subtitles as strings and writes lists of objects.
func parseJSON(r io.Reader) (watches []watch, ads, skipped int, err error) {
	dec := json.NewDecoder(r)
	tok, err := dec.Token()
	if err != nil {
		return nil, 0, 0, err
	}
	if d, ok := tok.(json.Delim); !ok || d != '[' {
		return nil, 0, 0, fmt.Errorf("expected a JSON array of history records, got %v", tok)
	}
	for dec.More() {
		var e entry
		if err := dec.Decode(&e); err != nil {
			// The decoder has consumed the whole record and filled what it could,
			// so a type error costs one field. After a syntax error it cannot
			// know where the next record begins.
			var typeErr *json.UnmarshalTypeError
			if !errors.As(err, &typeErr) {
				return nil, 0, 0, err
			}
		}
		if e.isAd() {
			ads++
			continue
		}
		w, ok := e.watch()
		if !ok {
			skipped++
			continue
		}
		watches = append(watches, w)
	}
	return watches, ads, skipped, nil
}

func (e entry) isAd() bool {
	for _, d := range e.Details {
		if d.Name == adDetail {
			return true
		}
	}
	return false
}

// watch normalizes one record, reporting false for anything with no title or
// no readable timestamp: without those there is nothing to store and nothing
// to deduplicate on.
func (e entry) watch() (watch, bool) {
	title := strings.TrimSpace(strings.TrimPrefix(e.Title, watchedPrefix))
	at, err := time.Parse(time.RFC3339, strings.TrimSpace(e.Time))
	if title == "" || err != nil {
		return watch{}, false
	}
	w := watch{
		Title:     title,
		URL:       strings.TrimSpace(e.TitleURL),
		VideoID:   videoID(e.TitleURL),
		WatchedAt: at,
	}
	if len(e.Subtitles) > 0 {
		w.Channel = strings.TrimSpace(e.Subtitles[0].Name)
	}
	return w, true
}

// videoRoutes are the path segments that name a video, with its id in the
// segment after. /v/ is the old flash embed; it still turns up in exports old
// enough to predate /embed/.
var videoRoutes = []string{"shorts", "live", "embed", "v"}

// videoID reads the video id out of any form of watch URL Takeout has written.
// The digest keys on it, so a form missed here falls back to the title and
// becomes a second row once an export spells it the other way.
//
// Route segments match by position: /@handle/shorts is a channel tab, and
// /playlist and /post carry segments that only look like ids. The id is not
// checked for shape, because rejecting one would re-key a stored record.
func videoID(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return ""
	}
	if v := u.Query().Get("v"); v != "" {
		return v
	}
	segs := strings.FieldsFunc(u.Path, func(r rune) bool { return r == '/' })
	// youtu.be puts the id where every other host puts a route name, so that
	// reading is gated on the host: on youtube.com the same shape is /playlist
	// or /feed, which name no video.
	if strings.EqualFold(strings.TrimPrefix(u.Host, "www."), "youtu.be") {
		if len(segs) == 1 {
			return segs[0]
		}
		return ""
	}
	// A channel handle may precede the route (/@fireship/shorts/<id>). Nothing
	// else may, which is what keeps /post/<id> reading as no video.
	if len(segs) > 1 && strings.HasPrefix(segs[0], "@") {
		segs = segs[1:]
	}
	if len(segs) == 2 && slices.Contains(videoRoutes, segs[0]) {
		return segs[1]
	}
	return ""
}

// htmlRecordStart opens one activity record; everything up to the next one is
// that record.
const htmlRecordStart = `<div class="outer-cell`

var (
	htmlBodyCell    = regexp.MustCompile(`(?is)<div class="content-cell[^"]*mdl-typography--body-1[^"]*"[^>]*>(.*?)</div>`)
	htmlCaptionCell = regexp.MustCompile(`(?is)<div class="content-cell[^"]*mdl-typography--caption[^"]*"[^>]*>(.*?)</div>`)
	htmlAnchor      = regexp.MustCompile(`(?is)<a\s[^>]*href="([^"]*)"[^>]*>(.*?)</a>`)
	htmlBreak       = regexp.MustCompile(`(?i)<br\s*/?>`)
	htmlTag         = regexp.MustCompile(`(?s)<[^>]*>`)
)

// parseHTML reads watch-history.html, which a default Takeout writes. One
// program generates the page, so patterns are enough to read it. Its timestamps
// carry a zone abbreviation, which is resolved against loc; one that loc does
// not know reads as UTC.
func parseHTML(r io.Reader, loc *time.Location) (watches []watch, ads, skipped int, err error) {
	doc, err := io.ReadAll(r)
	if err != nil {
		return nil, 0, 0, err
	}
	records := strings.Split(string(doc), htmlRecordStart)
	if len(records) < 2 {
		return nil, 0, 0, fmt.Errorf("no activity records — not a Takeout history page?")
	}
	for _, rec := range records[1:] { // [0] is the page preamble
		if isHTMLAd(rec) {
			ads++
			continue
		}
		cell := htmlBodyCell.FindStringSubmatch(rec)
		if cell == nil {
			skipped++
			continue
		}
		w, ok := parseHTMLRecord(cell[1], loc)
		if !ok {
			skipped++
			continue
		}
		watches = append(watches, w)
	}
	return watches, ads, skipped, nil
}

// isHTMLAd looks for the ad marker only in the record's caption cells, where
// the page writes its Details — a video legitimately titled "… From Google
// Ads" puts those words in the body cell and must stay a watch.
func isHTMLAd(rec string) bool {
	for _, c := range htmlCaptionCell.FindAllStringSubmatch(rec, -1) {
		if strings.Contains(c[1], adDetail) {
			return true
		}
	}
	return false
}

func parseHTMLRecord(cell string, loc *time.Location) (watch, bool) {
	var w watch
	for _, a := range htmlAnchor.FindAllStringSubmatch(cell, -1) {
		href, text := html.UnescapeString(a[1]), htmlText(a[2])
		switch {
		case isChannelURL(href):
			w.Channel = cmp.Or(w.Channel, text)
		case w.URL == "":
			w.URL, w.VideoID, w.Title = href, videoID(href), text
		}
	}
	lines := htmlLines(cell)
	if len(lines) == 0 {
		return w, false
	}
	// A removed video has no link, so its title is only the first line of
	// text; the timestamp is always the last.
	if w.Title == "" {
		w.Title = strings.TrimSpace(strings.TrimPrefix(lines[0], watchedPrefix))
	}
	for _, layout := range htmlTimeLayouts {
		if at, err := time.ParseInLocation(layout, lines[len(lines)-1], loc); err == nil {
			w.WatchedAt = at
			return w, w.Title != ""
		}
	}
	return w, false
}

// htmlTimeLayouts are the formats of the English export. A localized one is
// skipped rather than guessed at.
var htmlTimeLayouts = []string{
	"Jan 2, 2006, 3:04:05 PM MST",
	"Jan 2, 2006, 15:04:05 MST",
	time.RFC3339,
}

// htmlLines reduces one content cell to its non-empty text lines, <br> being
// the only line break Takeout uses inside a cell.
func htmlLines(cell string) []string {
	var out []string
	for _, l := range strings.Split(htmlBreak.ReplaceAllString(cell, "\n"), "\n") {
		if l = htmlText(l); l != "" {
			out = append(out, l)
		}
	}
	return out
}

// nbsp are the non-breaking spaces Takeout writes between the words of a
// timestamp; a layout that expects plain spaces would reject every one.
var nbsp = strings.NewReplacer("\u00a0", " ", "\u202f", " ")

func htmlText(s string) string {
	return strings.TrimSpace(nbsp.Replace(html.UnescapeString(htmlTag.ReplaceAllString(s, ""))))
}

// isChannelURL reports whether href points at a channel. A link that names a
// video does not, even where it starts like one: /@handle/shorts/<id>.
func isChannelURL(href string) bool {
	if videoID(href) != "" {
		return false
	}
	u, err := url.Parse(strings.TrimSpace(href))
	if err != nil {
		return false
	}
	for _, prefix := range []string{"/channel/", "/user/", "/c/", "/@"} {
		if strings.HasPrefix(u.Path, prefix) {
			return true
		}
	}
	return false
}
