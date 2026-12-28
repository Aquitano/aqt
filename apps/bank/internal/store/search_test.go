package store

import (
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/aquitano/aqt/apps/bank/internal/fail"
)

func TestSnippet(t *testing.T) {
	t.Run("engine highlight is unescaped and stripped of markup", func(t *testing.T) {
		got := Snippet("the &lt;b&gt;invoice&lt;/b&gt; &amp; the rest", "unused", "invoice")
		if want := "the <b>invoice</b> & the rest"; got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	})

	t.Run("long body centres on the match", func(t *testing.T) {
		body := strings.Repeat("padding words here ", 60) + "the hetzner invoice " + strings.Repeat("more words ", 60)
		got := Snippet("", body, "hetzner")
		if !strings.Contains(got, "hetzner invoice") {
			t.Fatalf("snippet lost the match: %q", got)
		}
		if len([]rune(got)) > snippetChars+4 {
			t.Errorf("snippet is %d chars, want at most %d", len([]rune(got)), snippetChars)
		}
		if !strings.HasPrefix(got, "…") {
			t.Errorf("a cut start should be marked: %q", got)
		}
	})

	t.Run("multiple matches anchor on the first", func(t *testing.T) {
		body := "alpha invoice " + strings.Repeat("filler ", 200) + "invoice again"
		got := Snippet("", body, "invoice")
		if !strings.HasPrefix(got, "alpha invoice") {
			t.Errorf("got %q, want the window to start at the first match", got)
		}
	})

	t.Run("no match falls back to the head of the body", func(t *testing.T) {
		body := "nothing relevant in here at all"
		if got := Snippet("", body, "hetzner"); got != body {
			t.Errorf("got %q, want %q", got, body)
		}
	})

	t.Run("empty body yields no snippet", func(t *testing.T) {
		if got := Snippet("", "   ", "anything"); got != "" {
			t.Errorf("got %q, want empty", got)
		}
	})

	t.Run("multi-byte text is cut on rune boundaries", func(t *testing.T) {
		for name, filler := range map[string]string{
			"japanese": "日本語の本文です",
			"emoji":    "🙂🎉🚀",
		} {
			t.Run(name, func(t *testing.T) {
				// No spaces anywhere, so nothing but the cut itself decides
				// where the window starts and ends.
				body := strings.Repeat(filler, 60) + "(hetzner)" + strings.Repeat(filler, 60)
				got := Snippet("", body, "hetzner")
				if !utf8.ValidString(got) {
					t.Errorf("snippet is not valid UTF-8: %q", got)
				}
				if !strings.Contains(got, "hetzner") {
					t.Errorf("snippet lost the match: %q", got)
				}
				if n := len([]rune(got)); n > snippetChars+4 {
					t.Errorf("snippet is %d chars, want at most %d", n, snippetChars)
				}
			})
		}
	})

	t.Run("a term inside a word is not a match", func(t *testing.T) {
		// "voice" occurs only as part of "invoicing", far into the body, so
		// the window stays at the head instead of chasing a false hit.
		body := "opening line " + strings.Repeat("filler ", 200) + "invoicing policy"
		got := Snippet("", body, "voice")
		if !strings.HasPrefix(got, "opening line") {
			t.Errorf("got %q, want the head of the body", got)
		}
	})
}

// A day is the server's day on every route, so the same --since selects the
// same messages in a search and in a listing.
func TestParseBoundaryReadsADayInTheServersZone(t *testing.T) {
	previous := time.Local
	time.Local = time.FixedZone("test", 2*60*60)
	t.Cleanup(func() { time.Local = previous })
	for in, want := range map[string]time.Time{
		"":                          {},
		"2026-08-14":                time.Date(2026, 8, 13, 22, 0, 0, 0, time.UTC),
		"2026-08-14T09:00:00+01:00": time.Date(2026, 8, 14, 8, 0, 0, 0, time.UTC),
	} {
		if got, err := ParseBoundary(in); err != nil || !got.Equal(want) {
			t.Errorf("%q: %v, %v, want %v", in, got, err, want)
		}
	}
	if _, err := ParseBoundary("yesterday"); !errors.Is(err, fail.ErrInvalid) {
		t.Errorf("yesterday: %v, want invalid input", err)
	}
}
