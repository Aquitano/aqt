// Package aichat reads ChatGPT and Claude.ai conversation exports.
// Source conversation IDs and stable message IDs keep reimports idempotent.
package aichat

import (
	"cmp"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"regexp"
	"slices"
	"strconv"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/ingest"
)

type Options struct{}

// emitConversation sends one conversation's messages. named identifies the
// conversation in issues.
func emitConversation(out ingest.Emitter, source, locator, named string, msgs []ingest.Message) error {
	if len(msgs) == 0 {
		out.Issue(ingest.Issuef(ingest.Skipped, "%s has no importable message", named))
		return nil
	}
	for _, m := range msgs {
		if m.ExternalID == "" {
			out.Issue(ingest.Issuef(ingest.Skipped, "record without an id in %s", named))
			continue
		}
		m.Source, m.Locator = source, locator
		if err := out.Message(m); err != nil {
			return err
		}
	}
	return nil
}

// eachInArray decodes a JSON array one element at a time, so an export of
// hundreds of megabytes is never held whole.
func eachInArray[T any](r io.Reader, name string, each func(T) error) error {
	dec := json.NewDecoder(r)
	tok, err := dec.Token()
	if err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	if d, ok := tok.(json.Delim); !ok || d != '[' {
		return fmt.Errorf("%s: not a JSON array", name)
	}
	for dec.More() {
		var v T
		if err := dec.Decode(&v); err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		if err := each(v); err != nil {
			return err
		}
	}
	if _, err := dec.Token(); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	return nil
}

// shardName matches the numbered files a ChatGPT export splits its
// conversations into (conversations-000.json to conversations-025.json). The
// digits are required: a looser match would also take
// conversation_asset_file_names.json, which is not a conversations array.
var shardName = regexp.MustCompile(`^conversations-(\d+)\.json$`)

// conversationFiles names the files at the export's root that hold its
// conversations: conversations.json, or else the numbered shards. Ordering is
// by number, not by name, so an export that stops zero-padding still reads in
// export order. missing lists the numbers absent between the first shard and
// the last: a lost file would otherwise import as a silently short archive.
func conversationFiles(fsys fs.FS) (names []string, missing []int, err error) {
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return nil, nil, err
	}
	type shard struct {
		num  int
		name string
	}
	var shards []shard
	for _, e := range entries {
		if e.Name() == "conversations.json" && !e.IsDir() {
			return []string{e.Name()}, nil, nil
		}
		m := shardName.FindStringSubmatch(e.Name())
		if m == nil || e.IsDir() {
			continue
		}
		if num, err := strconv.Atoi(m[1]); err == nil {
			shards = append(shards, shard{num, e.Name()})
		}
	}
	slices.SortFunc(shards, func(a, b shard) int { return cmp.Compare(a.num, b.num) })
	for i, s := range shards {
		names = append(names, s.name)
		if i > 0 {
			for n := shards[i-1].num + 1; n < s.num; n++ {
				missing = append(missing, n)
			}
		}
	}
	return names, missing, nil
}

// eachConversation decodes every conversation of an input, from a bare
// conversations.json or from the conversation files of an export zip, and
// reports missing shards as an Incomplete issue. It returns how many files it
// read, so a caller can tell an export without conversations.
func eachConversation[T any](raw ingest.Raw, fsys fs.FS, out ingest.Emitter, each func(file string, c T) error) (int, error) {
	if fsys == nil {
		f, err := raw.Open()
		if err != nil {
			return 0, err
		}
		defer f.Close()
		return 1, eachInArray(f, raw.Name, func(c T) error { return each(raw.Name, c) })
	}
	names, missing, err := conversationFiles(fsys)
	if err != nil {
		return 0, err
	}
	if len(missing) > 0 {
		out.Issue(ingest.Issuef(ingest.Incomplete, "conversation shards %v are missing", missing))
	}
	for _, name := range names {
		err := func() error {
			f, err := fsys.Open(name)
			if err != nil {
				return err
			}
			defer f.Close()
			return eachInArray(f, name, func(c T) error { return each(name, c) })
		}()
		if err != nil {
			return 0, err
		}
	}
	return len(names), nil
}

func parseTimestamp(s string) time.Time {
	return ingest.ParseTime(s, time.RFC3339, "2006-01-02T15:04:05", "2006-01-02 15:04:05")
}
