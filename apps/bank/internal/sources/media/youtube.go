package media

import (
	"bytes"
	"cmp"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/content"
	"github.com/aquitano/aqt/apps/bank/internal/fieldhash"
	"github.com/aquitano/aqt/apps/bank/internal/ingest"
	"github.com/aquitano/aqt/apps/bank/internal/library"
)

const maxYouTubeBytes = 512 << 20

func youtubeDataFile(name string) bool {
	lower := strings.ToLower(name)
	if strings.HasSuffix(lower, "watch-history.json") || strings.HasSuffix(lower, "watch-history.html") {
		return true
	}
	ext := path.Ext(lower)
	return (ext == ".csv" || ext == ".json") && (strings.Contains(lower, "playlist") || strings.Contains(lower, "library") || strings.Contains(lower, "songs"))
}

// YouTube reads a Google Takeout zip, or one watch-history, playlist or music
// library file taken out of it.
type YouTube struct{}

type YouTubeOptions struct {
	Source  string `json:"source,omitempty" help:"Source name to file the records under (default youtube)."`
	Account string `json:"account,omitempty" help:"Account identity; keep it stable across imports."`
}

func (o *YouTubeOptions) Normalize() error {
	o.Source = cmp.Or(o.Source, "youtube")
	return ingest.ValidSource(o.Source)
}

func (YouTube) Kind() string { return "youtube-media" }

// readYouTubeInputs reads the files the import uses, up to budget bytes of
// them together.
func readYouTubeInputs(raw ingest.Raw, budget int64) ([]Input, error) {
	exp, err := ingest.OpenExport(raw)
	if err != nil {
		return nil, err
	}
	defer exp.Close()
	var inputs []Input
	read := func(name string, r io.Reader) error {
		data, err := io.ReadAll(io.LimitReader(r, budget+1))
		if err != nil {
			return err
		}
		if budget -= int64(len(data)); budget < 0 {
			return fmt.Errorf("YouTube inputs exceed the total byte limit at %s", name)
		}
		inputs = append(inputs, Input{Name: name, Bytes: data})
		return nil
	}
	if exp.FS == nil {
		var file *os.File
		if file, err = raw.Open(); err != nil {
			return nil, err
		}
		defer file.Close()
		err = read(raw.Name, file)
		return inputs, err
	}
	err = fs.WalkDir(exp.FS, ".", func(name string, d fs.DirEntry, err error) error {
		switch {
		case err != nil:
			return err
		case d.IsDir() && name != "." && strings.HasPrefix(d.Name(), "."):
			return fs.SkipDir
		case !d.Type().IsRegular() || !youtubeDataFile(name):
			return nil
		}
		file, err := exp.FS.Open(name)
		if err != nil {
			return err
		}
		defer file.Close()
		return read(name, file)
	})
	return inputs, err
}

// youtubeExport collects the records of one import. Several files name the same
// video, so items holds where each one is in the batch.
type youtubeExport struct {
	opts  YouTubeOptions
	out   ingest.Emitter
	batch library.ImportBatch
	items map[string]int
}

func (YouTube) Parse(_ context.Context, raw ingest.Raw, opts YouTubeOptions, out ingest.Emitter) error {
	inputs, err := readYouTubeInputs(raw, maxYouTubeBytes)
	if err != nil {
		return err
	}
	x := youtubeExport{opts: opts, out: out, batch: library.ImportBatch{Version: 1}, items: map[string]int{}}
	jsonHistory := slices.ContainsFunc(inputs, youtubeHistoryJSON)
	for _, input := range inputs {
		lower := strings.ToLower(input.Name)
		var err error
		switch {
		case youtubeHistoryJSON(input):
			err = x.history(input, parseJSON)
		case strings.HasSuffix(lower, "watch-history.html"):
			if !jsonHistory {
				err = x.history(input, func(r io.Reader) ([]watch, int, int, error) { return parseHTML(r, time.Local) })
			}
		case strings.HasSuffix(lower, ".csv"):
			err = x.collectionCSV(input)
		case strings.HasSuffix(lower, ".json"):
			err = x.collectionJSON(input)
		}
		if err != nil {
			return fmt.Errorf("%s: %w", input.Name, err)
		}
	}
	if len(x.batch.Activity)+len(x.batch.Collections) == 0 {
		return errors.New("no usable YouTube history or collections found")
	}
	return out.Library(x.batch)
}

func youtubeHistoryJSON(input Input) bool {
	lower := strings.ToLower(input.Name)
	if !strings.HasSuffix(lower, ".json") {
		return false
	}
	if strings.HasSuffix(lower, "watch-history.json") {
		return true
	}
	decoder := json.NewDecoder(bytes.NewReader(input.Bytes))
	if token, err := decoder.Token(); err != nil || token != json.Delim('[') || !decoder.More() {
		return false
	}
	var first struct {
		Time     json.RawMessage `json:"time"`
		TitleURL json.RawMessage `json:"titleUrl"`
		Header   json.RawMessage `json:"header"`
	}
	if err := decoder.Decode(&first); err != nil {
		return false
	}
	return len(first.Time) > 0 && (len(first.TitleURL) > 0 || len(first.Header) > 0)
}

func (x *youtubeExport) identity(external string) library.Identity {
	return library.Identity{Source: x.opts.Source, Account: x.opts.Account, ExternalID: external}
}

// addItem files item under its video id, or under fallback when the export
// names none, and returns the item's id. A later record of the same item fills
// in what earlier ones lacked and keeps their provenance as evidence.
func (x *youtubeExport) addItem(item library.Item, video, creator, fallback string) string {
	external := fallback
	if video != "" {
		external = item.Kind + ":" + video
		item.Provider, item.ProviderID = "youtube", video
		item.URL = cmp.Or(item.URL, "https://www.youtube.com/watch?v="+url.QueryEscape(video))
	}
	if creator != "" {
		item.Creators = []string{creator}
	}
	item.Title = cmp.Or(item.Title, video, "Untitled exported entry")
	item.Identity = x.identity(external)
	item.ID = library.StableID("item", item.Identity)
	index, exists := x.items[item.ID]
	if !exists {
		x.items[item.ID] = len(x.batch.Items)
		x.batch.Items = append(x.batch.Items, item)
		return item.ID
	}
	existing := &x.batch.Items[index]
	if item.Title != item.ProviderID || existing.Title == existing.ProviderID {
		existing.Title = item.Title
	}
	existing.URL = cmp.Or(item.URL, existing.URL)
	existing.Album = cmp.Or(item.Album, existing.Album)
	if len(item.Creators) > 0 {
		existing.Creators = item.Creators
	}
	existing.Evidence = append(existing.Evidence, existing.Provenance)
	existing.Provenance = item.Provenance
	return item.ID
}

func (x *youtubeExport) history(input Input, parse func(io.Reader) ([]watch, int, int, error)) error {
	watches, ads, skipped, err := parse(bytes.NewReader(input.Bytes))
	if err != nil {
		return err
	}
	for range ads {
		x.out.Issue(ingest.Issuef(ingest.Dropped, "%s: advertisement", input.Name))
	}
	for range skipped {
		x.out.Issue(ingest.Issuef(ingest.Skipped, "%s: unreadable history record", input.Name))
	}
	seen := map[string]int{}
	for i, w := range watches {
		at := provenance(input.Name, "history record %d", i+1)
		itemID := x.addItem(library.Item{Kind: "video", Title: w.Title, URL: w.URL, Provenance: at},
			w.VideoID, w.Channel, "unavailable-title:"+fieldhash.Hex(w.Title))
		id := x.identity(watchDigest(w, seen))
		x.batch.Activity = append(x.batch.Activity, library.Activity{
			Identity: id, ID: library.StableID("activity", id), ItemID: itemID, Kind: "watch", Title: w.Title,
			Occurred: library.Date{Value: w.WatchedAt.Format(time.RFC3339Nano), Precision: "instant"}, Provenance: at,
		})
	}
	return nil
}

// collectionFile is a playlist or music library file being read. Its sum names
// the snapshot, and the entries that carry no id of their own.
type collectionFile struct {
	*youtubeExport
	name  string
	sum   string
	music bool
}

func (x *youtubeExport) collectionFile(input Input) collectionFile {
	base := strings.ToLower(filepath.Base(input.Name))
	return collectionFile{
		youtubeExport: x, name: input.Name, sum: content.Sum(input.Bytes).String(),
		music: base == "music-library-songs.csv" || base == "music-library-songs.json",
	}
}

func (f collectionFile) collection(native, title, description string) library.Collection {
	title = cmp.Or(title, strings.TrimSuffix(filepath.Base(f.name), filepath.Ext(f.name)))
	kind, external := "playlist", cmp.Or(native, "playlist-file:"+title)
	if f.music {
		kind, external = "library", cmp.Or(native, "music-library")
	}
	id := f.identity(external)
	return library.Collection{
		Identity: id, ID: library.StableID("collection", id), Kind: kind, Title: title, Description: description,
		Snapshot: &library.Snapshot{
			ExternalID: fieldhash.Hex(external, f.sum), Captured: library.Date{Precision: "unknown"},
			Completeness: "unknown", Provenance: provenance(f.name, "collection export"),
		},
	}
}

// collectionEntry is one row of a collection file. A nil position is one the
// export does not give.
type collectionEntry struct {
	row                                   int
	video, title, url, creator, album, id string
	position                              *int
	added                                 library.Date
}

func (f collectionFile) addEntry(c *library.Collection, e collectionEntry) error {
	position := -1
	if e.position != nil {
		if position = *e.position; position < 0 {
			return fmt.Errorf("row %d has an invalid playlist position", e.row)
		}
	}
	kind := "video"
	if f.music {
		kind = "track"
	}
	byRow := fmt.Sprintf("file:%s:row:%d", f.sum, e.row)
	itemID := f.addItem(library.Item{Kind: kind, Title: e.title, URL: e.url, Album: e.album, Provenance: provenance(f.name, "collection row %d", e.row)},
		e.video, e.creator, byRow)
	c.Snapshot.Entries = append(c.Snapshot.Entries, library.Entry{ItemID: itemID, Position: position, ExternalID: cmp.Or(e.id, byRow), Added: e.added})
	return nil
}

// fillPositions gives the entries the export left without a position the free
// ones, in order.
func fillPositions(entries []library.Entry) error {
	used := map[int]bool{-1: true}
	for _, entry := range entries {
		if entry.Position != -1 && used[entry.Position] {
			return fmt.Errorf("two collection entries have the position %d", entry.Position)
		}
		used[entry.Position] = true
	}
	next := 0
	for i := range entries {
		if entries[i].Position != -1 {
			continue
		}
		for used[next] {
			next++
		}
		entries[i].Position = next
		used[next] = true
	}
	return nil
}

// collectionCSV reads a file that can hold several tables: a playlist's own
// row under one header, then its videos under another.
func (x *youtubeExport) collectionCSV(input Input) error {
	f := x.collectionFile(input)
	r := csv.NewReader(bytes.NewReader(input.Bytes))
	r.FieldsPerRecord = -1
	type table struct {
		library.Collection
		listsEntries bool
	}
	var tables []*table
	byKey := map[string]*table{}
	open := func(id, title, description string) *table {
		key := cmp.Or(id, title)
		if byKey[key] == nil {
			byKey[key] = &table{Collection: f.collection(id, title, description)}
			tables = append(tables, byKey[key])
		}
		return byKey[key]
	}
	var columns ingest.Columns
	var active *table
	for row := 1; ; row++ {
		values, err := r.Read()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("CSV row %d: %w", row, err)
		}
		header := ingest.ReadColumns(values)
		tracks := header.Has("trackid") || header.Has("songid") || header.Has("tracktitle") || header.Has("songtitle")
		entries := tracks || header.Has("videoid")
		if entries || header.Has("playlistid") {
			columns = header
			f.music = f.music || tracks
			if entries && active == nil && !header.Has("playlistid") {
				active = open("", "", "")
			}
			if entries && active != nil {
				active.listsEntries = true
			}
			continue
		}
		get := func(names ...string) string { return columns.Get(values, names...) }
		link := get("videourl", "songurl", "trackurl", "url")
		video := cmp.Or(get("videoid", "trackid", "songid"), videoID(link))
		title := get("videotitle", "tracktitle", "songtitle")
		playlist := get("playlistid")
		if video == "" && title == "" {
			if playlist != "" {
				active = open(playlist, get("playlisttitle", "playlistname", "title", "name"), get("description"))
			}
			continue
		}
		if playlist != "" {
			active = open(playlist, get("playlisttitle", "playlistname"), "")
		} else if active == nil {
			active = open("", "", "")
		}
		entry := collectionEntry{
			row: row, video: video, title: cmp.Or(title, get("title", "name")), url: link,
			creator: get("artistname", "artist", "channelname", "channeltitle"), album: get("albumtitle", "album"),
			id: get("playlistitemid", "entryid"),
		}
		added := get("timeadded", "dateadded", "playlistvideocreationtimestamp", "addedat", "timestamp")
		if entry.added, err = exportDate(added); err != nil {
			entry.added = library.Date{Precision: "unknown"}
			x.out.Issue(ingest.Issuef(ingest.Damaged, "%s: CSV row %d kept with unknown addition date %q", input.Name, row, added))
		}
		if position := get("position", "playlistposition"); position != "" {
			n, err := strconv.Atoi(position)
			if err != nil {
				return fmt.Errorf("row %d has an invalid playlist position", row)
			}
			entry.position = &n
		}
		if err := f.addEntry(&active.Collection, entry); err != nil {
			return err
		}
	}
	if len(tables) == 0 {
		x.noCollection(input)
	}
	for _, t := range tables {
		if f.music {
			t.Kind = "library"
		}
		if err := fillPositions(t.Snapshot.Entries); err != nil {
			return err
		}
		// A file that only describes a playlist says nothing about what is in it.
		if len(t.Snapshot.Entries) == 0 && !t.listsEntries {
			t.Snapshot = nil
		}
		x.batch.Collections = append(x.batch.Collections, t.Collection)
	}
	return nil
}

func (x *youtubeExport) noCollection(input Input) {
	x.out.Issue(ingest.Issuef(ingest.Skipped, "%s: no supported collection columns", input.Name))
}

type youtubeEntryJSON struct {
	VideoID  string          `json:"videoId"`
	TrackID  string          `json:"trackId"`
	ID       string          `json:"id"`
	Title    string          `json:"title"`
	URL      string          `json:"url"`
	TitleURL string          `json:"titleUrl"`
	Artist   string          `json:"artist"`
	Album    string          `json:"album"`
	Added    string          `json:"timeAdded"`
	AddedAt  string          `json:"addedAt"`
	EntryID  string          `json:"entryId"`
	Position *int            `json:"position"`
	Time     json.RawMessage `json:"time"`
}

type youtubeCollectionJSON struct {
	Kind         string             `json:"kind"`
	PlaylistID   string             `json:"playlistId"`
	ID           string             `json:"id"`
	Title        string             `json:"title"`
	Description  string             `json:"description"`
	Items        []youtubeEntryJSON `json:"items"`
	Entries      []youtubeEntryJSON `json:"entries"`
	Completeness string             `json:"completeness"`
	Captured     library.Date       `json:"captured"`
}

func (x *youtubeExport) collectionJSON(input Input) error {
	var payload youtubeCollectionJSON
	target := any(&payload)
	if bytes.HasPrefix(bytes.TrimSpace(input.Bytes), []byte("[")) {
		target = &payload.Items
	}
	if err := json.Unmarshal(input.Bytes, target); err != nil {
		return err
	}
	entries := payload.Items
	if entries == nil {
		entries = payload.Entries
	}
	if entries == nil {
		x.noCollection(input)
		return nil
	}
	f := x.collectionFile(input)
	f.music = f.music || payload.Kind == "library" || slices.ContainsFunc(entries, func(e youtubeEntryJSON) bool { return e.TrackID != "" })
	collection := f.collection(cmp.Or(payload.PlaylistID, payload.ID), payload.Title, payload.Description)
	collection.Snapshot.Completeness = cmp.Or(payload.Completeness, "unknown")
	if payload.Captured != (library.Date{}) {
		collection.Snapshot.Captured = payload.Captured
	}
	for i, e := range entries {
		if len(e.Time) > 0 {
			return fmt.Errorf("entry %d contains watch-history time; import it as YouTube watch history", i+1)
		}
		link := cmp.Or(e.URL, e.TitleURL)
		video := cmp.Or(e.VideoID, e.TrackID, e.ID, videoID(link))
		if video == "" && e.Title == "" {
			return fmt.Errorf("collection entry %d has neither identity nor title", i+1)
		}
		added, err := exportDate(cmp.Or(e.Added, e.AddedAt))
		if err != nil {
			return fmt.Errorf("entry %d: %w", i+1, err)
		}
		if err := f.addEntry(&collection, collectionEntry{
			row: i + 1, video: video, title: e.Title, url: link, creator: e.Artist, album: e.Album,
			id: e.EntryID, position: e.Position, added: added,
		}); err != nil {
			return err
		}
	}
	if err := fillPositions(collection.Snapshot.Entries); err != nil {
		return err
	}
	x.batch.Collections = append(x.batch.Collections, collection)
	return nil
}
