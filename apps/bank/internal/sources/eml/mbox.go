package eml

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"regexp"
)

// mboxEnvelope matches the "From " line that separates messages in every mbox
// variant in the wild: the literal word From, one whitespace-free address
// token (Thunderbird writes a bare "-"), then an asctime date, optionally with
// a zone before the year — numeric as Gmail Takeout writes it, alphabetic
// ("MET", "GMT", "PDT") as procmail, pine and mail.local do.
//
// The shape and not a blank line before it makes the envelope: a body can end
// without a trailing newline, and mboxo producers do not quote body lines that
// start with "From ". A pasted git format-patch header therefore splits one
// message into two, which misattributes text but loses none. Demanding the blank
// line would merge whole messages into the one before.
var mboxEnvelope = regexp.MustCompile(
	`^From \S+ +[A-Za-z]{3} +[A-Za-z]{3} +\d{1,2} +\d{1,2}:\d{2}(:\d{2})?( +([+-]\d{4}|[A-Za-z]{2,5}))? +\d{4}`)

// mboxEnvelopeLoose recognises an envelope by its head alone, stopping before
// the zone and year that dialects disagree about. Too weak to split on, but
// strong enough to notice a dialect mboxEnvelope does not know — the case
// where a whole file collapses into a single message.
var mboxEnvelopeLoose = regexp.MustCompile(`(?m)^From \S+ +[A-Za-z]{3} +[A-Za-z]{3} +\d{1,2} +\d{1,2}:\d{2}`)

// looksUnsplit reports whether raw, the only message a file produced, still
// carries an envelope line below its own. Reporting a merged file as "1 new"
// is the worst outcome the splitter has, so importers say so out loud.
func looksUnsplit(raw []byte) bool {
	if i := bytes.IndexByte(raw, '\n'); i >= 0 {
		raw = raw[i+1:]
	}
	return mboxEnvelopeLoose.Match(raw)
}

// maxMboxMessage bounds one message's buffer. Real mail tops out around a
// tenth of this; only a file in a dialect the splitter does not recognise —
// where no separator ever matches and the whole file becomes "one message" —
// grows past it, and that must become a diagnostic, not an OOM. A var only so
// tests need not buffer 128 MB to see the diagnostic.
var maxMboxMessage = 128 << 20

// SplitMbox streams messages out of an mbox file (mboxrd quoting, as written
// by Gmail Takeout), calling fn with each raw RFC 822 message.
func SplitMbox(r io.Reader, fn func(raw []byte) error) error {
	br := bufio.NewReaderSize(r, 1<<20)
	var cur bytes.Buffer
	flush := func() error {
		if cur.Len() == 0 {
			return nil
		}
		raw := bytes.Clone(cur.Bytes())
		cur.Reset()
		return fn(raw)
	}
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 {
			switch {
			case mboxEnvelope.Match(line):
				if err := flush(); err != nil {
					return err
				}
			case bytes.HasPrefix(line, []byte(">")) && bytes.HasPrefix(bytes.TrimLeft(line, ">"), []byte("From ")):
				cur.Write(line[1:]) // mboxrd: strip one level of > quoting
			default:
				cur.Write(line)
			}
			if cur.Len() > maxMboxMessage {
				return fmt.Errorf("a single message grew past %d MB without an mbox separator — not a recognised mbox dialect?", maxMboxMessage>>20)
			}
		}
		if errors.Is(err, io.EOF) {
			return flush()
		}
		if err != nil {
			return err
		}
	}
}
