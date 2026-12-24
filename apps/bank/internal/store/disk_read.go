package store

import (
	"context"
	"encoding/hex"
	"fmt"
	"strings"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/content"
	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/page"
	"github.com/aquitano/aqt/apps/bank/internal/ref"
	"github.com/aquitano/aqt/apps/bank/internal/search"
)

// refHeadBytes is how much of a BLAKE3 digest a printed ref keeps: 16 hex
// characters. At five million contents twelve characters would give about a
// 4% chance of two sharing one; sixteen make it negligible.
const refHeadBytes = 8

const refSQL = `'` + string(ref.KindContent) + `:' || encode(substr(c.blake3, 1, 8), 'hex')`

// RefCandidate is one content an ambiguous ref matches, with the shortest
// ref that names it alone.
type RefCandidate struct {
	Ref    string `json:"ref"`
	Size   int64  `json:"size"`
	Volume string `json:"volume,omitempty"`
	Path   string `json:"path,omitempty"`
}

type AmbiguousRefError struct {
	Ref        string
	Candidates []RefCandidate
}

func (e *AmbiguousRefError) Error() string {
	var b strings.Builder
	fmt.Fprintf(&b, "ref %s is ambiguous: it matches %d contents; use a longer ref", e.Ref, len(e.Candidates))
	for _, c := range e.Candidates {
		fmt.Fprintf(&b, "\n  %s  %d bytes", c.Ref, c.Size)
		if c.Path != "" {
			fmt.Fprintf(&b, "  %s:%s", c.Volume, c.Path)
		}
	}
	return b.String()
}

// resolveRef returns the one content a parsed ref names. The equality on the
// first eight bytes keeps the lookup on contents_ref_idx; the longer prefix
// only filters the few rows that share it.
func (s *Store) resolveRef(ctx context.Context, cited ref.Content) (int64, error) {
	prefix := cited.Hex()
	head, _ := hex.DecodeString(prefix[:2*refHeadBytes])
	matches, err := collect[struct {
		ID int64
		RefCandidate
	}](ctx, s.pool, `select c.id, encode(c.blake3, 'hex') as ref, c.size_bytes as size, coalesce(v.label, '') as volume, coalesce(p.path, '') as path
		from contents c
		left join lateral (select e.volume_id, e.path from entry_versions ver join entries e on e.id = ver.entry_id
			where ver.content_id = c.id
			order by ver.replaced_scan is not null, e.missing_scan is not null, e.id limit 1) p on true
		left join volumes v on v.id = p.volume_id
		where substr(c.blake3, 1, 8) = $1 and starts_with(encode(c.blake3, 'hex'), $2)
		order by c.id`, head, prefix)
	switch {
	case err != nil:
		return 0, err
	case len(matches) == 0:
		return 0, fmt.Errorf("ref %s: %w", cited, ErrNotFound)
	case len(matches) == 1:
		return matches[0].ID, nil
	}
	ambiguous := &AmbiguousRefError{Ref: cited.String()}
	for i, m := range matches {
		n := len(prefix)
		for j, other := range matches {
			if i != j {
				n = max(n, commonPrefix(m.Ref, other.Ref)+1)
			}
		}
		m.Ref = string(ref.KindContent) + ":" + m.Ref[:min(n, len(m.Ref))]
		ambiguous.Candidates = append(ambiguous.Candidates, m.RefCandidate)
	}
	return 0, ambiguous
}

func commonPrefix(a, b string) int {
	n := 0
	for n < len(a) && n < len(b) && a[n] == b[n] {
		n++
	}
	return n
}

// contentLookupWhere selects content c by the $1 and $2 lookupContent returns.
const contentLookupWhere = `(($1::bigint <> 0 and c.id = (select content_id from entries where id = $1))
 or ($1::bigint = 0 and c.id = $2))`

// lookupContent names a content by an entry that holds it, or by its ref when
// entryID is zero.
func (s *Store) lookupContent(ctx context.Context, entryID int64, cited ref.Content) (args, error) {
	if entryID != 0 {
		return args{entryID, 0}, nil
	}
	contentID, err := s.resolveRef(ctx, cited)
	return args{0, contentID}, err
}

// Hit is one entry as search, show and dupes print it.
type Hit struct {
	ID       int64      `json:"id"`
	VolumeID string     `json:"volume_id"`
	Volume   string     `json:"volume"`
	Kind     string     `json:"kind"`
	Path     string     `json:"path"`
	Size     int64      `json:"size"`
	Modified *time.Time `json:"modified,omitempty"`
	Ref      string     `json:"ref,omitempty"`
	Missing  bool       `json:"missing,omitempty"`
	// Version is set on the places of a content: current while the entry
	// holds it, previous once its bytes changed. A previous place carries the
	// size, modified time and ref the entry had then.
	Version string  `json:"version,omitempty"`
	Score   float64 `json:"score,omitempty"`
}

const (
	VersionCurrent  = "current"
	VersionPrevious = "previous"
)

const hitColumns = `e.id, e.volume_id::text as volume_id, v.label as volume, e.kind, e.path, e.size_bytes as size, e.modified_at as modified,
	e.missing_scan is not null as missing, coalesce(` + refSQL + `, '') as ref`

const hitJoins = ` join volumes v on v.id = e.volume_id left join contents c on c.id = e.content_id`

const hitFrom = ` from entries e` + hitJoins

type SearchOptions struct {
	Query string
	// Match is how the words must match, each in the name, the path or as a
	// fragment of the name: best match by default.
	Match    search.Mode
	Exact    bool
	VolumeID string
	Ext      string
	Kind     string
	// Under restricts to a folder, volume-relative; it needs VolumeID.
	Under string
	// Current leaves out contents that entries held before their bytes changed.
	Current bool
	Limit   int
	Offset  int
}

// Search ranks name matches above path matches above name fragments. A query
// with no text lists whatever the filters select, in path order. Pieces with
// no indexed terms are ignored; if none remain, the query matches nothing.
func (s *Store) Search(ctx context.Context, o SearchOptions) ([]Hit, error) {
	q, err := s.newSearch(o, "e")
	if err != nil {
		return nil, err
	}
	q.where = append(q.where, q.entryFilters(copiesOf(o, false))...)
	// Limit before the joins so ParadeDB can select the page inside the index.
	return collect[Hit](ctx, s.pool, `select `+hitColumns+`, e.score from (
		select e.id, e.volume_id, e.kind, e.path, e.size_bytes, e.modified_at, e.missing_scan, e.content_id,
		`+q.score+` as score from entries e`+
		q.tail(o)+`) e`+hitJoins+` order by e.score desc, `+q.ties, q.args...)
}

// diskSearch holds what entries and members share: the words, the ext and kind
// filters, the order and the page. Both BM25 indexes share the name and path
// search fields; only the entry index also includes volume, kind and ext filters.
type diskSearch struct {
	args
	where        []string
	score, order string
	ties         string
}

func (s *Store) newSearch(o SearchOptions, alias string) (*diskSearch, error) {
	switch {
	case strings.TrimSpace(o.Query) == "" && o.VolumeID == "" && o.Ext == "" && o.Kind == "" && o.Under == "":
		return nil, fail.Invalidf("search needs words or a filter")
	case o.Under != "" && o.VolumeID == "":
		return nil, fail.Invalidf("--under needs a volume")
	}
	q := &diskSearch{score: "0::real", ties: alias + `.path collate "C", ` + alias + ".id"}
	q.order = q.ties
	if strings.TrimSpace(o.Query) != "" {
		parsed, ok, err := parseQuery(o)
		if err != nil {
			return nil, err
		}
		if !ok {
			q.where = append(q.where, "false")
		} else {
			q.where = append(q.where, alias+".id @@@ "+parsed.Clause(nameFields, q.next))
			q.score = "paradedb.score(" + alias + ".id)"
			// ID tie-breaking lets ParadeDB select the page inside the index.
			q.ties = alias + ".id"
			q.order = q.score + " desc, " + q.ties
		}
	}
	if o.Kind != "" {
		q.where = append(q.where, alias+".kind = "+q.next(o.Kind))
	}
	return q, nil
}

func (q *diskSearch) tail(o SearchOptions) string {
	return ` where ` + strings.Join(q.where, " and ") + ` order by ` + q.order +
		` limit ` + q.next(page.Limit(o.Limit)) + ` offset ` + q.next(o.Offset)
}

// MemberHit is a file or folder inside an archive, with the places the
// archive lives, present copies first.
type MemberHit struct {
	ID        int64      `json:"id"`
	ArchiveID int64      `json:"-"`
	Kind      string     `json:"kind"`
	Path      string     `json:"path"`
	Size      int64      `json:"size"`
	Modified  *time.Time `json:"modified,omitempty"`
	CRC32     string     `json:"crc32,omitempty"`
	Encrypted bool       `json:"encrypted,omitempty"`
	Score     float64    `json:"score,omitempty"`
	Archive   []Hit      `json:"archive"`
}

// SearchMembers finds files inside archives with the words and filters of
// Search. The volume and the folder filter where the archive lives; a folder
// that is the archive itself selects its members.
func (s *Store) SearchMembers(ctx context.Context, o SearchOptions) ([]MemberHit, error) {
	q, err := s.newSearch(o, "m")
	if err != nil {
		return nil, err
	}
	q.where = append(q.where, q.holders("m.archive_id", copiesOf(o, true)))
	if o.Ext != "" {
		q.where = append(q.where, "m.ext = "+q.next(searchExt(o.Ext)))
	}
	hits, err := collect[MemberHit](ctx, s.pool, `select m.id, m.archive_id, m.kind, m.path, m.size_bytes as size, m.modified_at as modified,
		coalesce(lpad(to_hex(m.crc32), 8, '0'), '') as crc32, m.encrypted, `+q.score+` as score from members m`+q.tail(o), q.args...)
	if err != nil {
		return nil, err
	}
	ids := make([]int64, len(hits))
	for i, h := range hits {
		ids[i] = h.ArchiveID
	}
	places, err := s.occurrences(ctx, ids, 0, false, copiesOf(o, true))
	for i, h := range hits {
		hits[i].Archive = places[h.ArchiveID]
	}
	return hits, err
}

// EntryDetail is everything known about one entry, plus the other places its
// content lives.
type EntryDetail struct {
	Hit
	ContentID  *int64         `json:"-"`
	Name       string         `json:"name"`
	FileID     *int64         `json:"file_id,omitempty"`
	Created    *time.Time     `json:"created,omitempty"`
	Accessed   *time.Time     `json:"accessed,omitempty"`
	Changed    *time.Time     `json:"changed,omitempty"`
	Attributes int32          `json:"attributes"`
	HashState  string         `json:"hash_state"`
	GitRemote  *string        `json:"git_remote,omitempty"`
	FirstSeen  time.Time      `json:"first_seen"`
	Updated    time.Time      `json:"updated"`
	Listed     *time.Time     `json:"listed,omitempty"`
	MissingAt  *time.Time     `json:"missing_since,omitempty"`
	Versions   []EntryVersion `json:"versions,omitempty"`
	Copies     []Hit          `json:"copies,omitempty"`
	SetAside   *DedupeMove    `json:"set_aside,omitempty" doc:"Set when dedupe moved this copy into its disk's quarantine folder."`
	// Archive is set once the entry's content was read as an archive, Text
	// once it was read as a document.
	Archive  *ArchiveInfo    `json:"archive,omitempty"`
	Text     *TextInfo       `json:"text,omitempty"`
	Metadata *MetadataDetail `json:"metadata,omitempty"`
}

type ArchiveInfo struct {
	Format  string `json:"format,omitempty"`
	Status  string `json:"status"`
	Detail  string `json:"detail,omitempty"`
	Members int64  `json:"members"`
}

func (s *Store) Entry(ctx context.Context, id int64) (EntryDetail, error) {
	d, err := one[EntryDetail](ctx, s.pool, `select `+hitColumns+`, e.content_id, e.name, e.file_id, e.created_at as created, e.accessed_at as accessed,
		       e.changed_at as changed, e.attributes, e.hash_state, e.git_remote,
		       (select started_at from scans where id = e.first_scan) as first_seen, (select started_at from scans where id = e.updated_scan) as updated,
		       (select started_at from scans where id = e.listed_scan) as listed, (select started_at from scans where id = e.missing_scan) as missing_at,
		       (select json_build_object('format', a.format, 'status', a.status, 'detail', a.detail, 'members', a.members)
		        from archives a where a.content_id = e.content_id) as archive`+hitFrom+` where e.id = $1`, id)
	if err != nil {
		return d, fmt.Errorf("entry %d: %w", id, err)
	}
	if d.Versions, err = s.versions(ctx, id); err != nil {
		return d, err
	}
	d.SetAside, err = optional(one[DedupeMove](ctx, s.pool, `select entry_id, kept_entry_id, content_id, moved_to, moved_at from dedupe_moves where entry_id = $1`, id))
	if err != nil || d.ContentID == nil {
		return d, err
	}
	copiesByContent, err := s.occurrences(ctx, []int64{*d.ContentID}, id, false, copies{})
	if err != nil {
		return d, err
	}
	d.Copies = copiesByContent[*d.ContentID]
	if d.Text, err = optional(one[TextInfo](ctx, s.pool, `select `+textInfoColumns+` from texts t where t.content_id = $1`, *d.ContentID)); err != nil {
		return d, err
	}
	d.Metadata, err = optional(s.Metadata(ctx, id, ref.Content{}))
	return d, err
}

// EntryVersion is one content an entry held, from the scan that first saw it
// to the scan that saw the bytes change.
type EntryVersion struct {
	Ref          string     `json:"ref"`
	Size         int64      `json:"size"`
	Modified     *time.Time `json:"modified,omitempty"`
	Version      string     `json:"version"`
	FirstScan    int64      `json:"first_scan"`
	FirstSeen    time.Time  `json:"first_seen"`
	ReplacedScan *int64     `json:"replaced_scan,omitempty"`
	Replaced     *time.Time `json:"replaced,omitempty"`
}

// versions lists an entry's contents, newest first.
func (s *Store) versions(ctx context.Context, entryID int64) ([]EntryVersion, error) {
	return collect[EntryVersion](ctx, s.pool, `select `+refSQL+` as ref, ver.size_bytes as size, ver.modified_at as modified,
		case when ver.replaced_scan is null then '`+VersionCurrent+`' else '`+VersionPrevious+`' end as version,
		ver.first_scan, f.started_at as first_seen, ver.replaced_scan, r.started_at as replaced
		from entry_versions ver join contents c on c.id = ver.content_id join scans f on f.id = ver.first_scan
		left join scans r on r.id = ver.replaced_scan
		where ver.entry_id = $1 order by ver.id desc`, entryID)
}

// ContentDetail is one unique content and every place it lives.
type ContentDetail struct {
	Ref         string         `json:"ref"`
	BLAKE3      content.Digest `json:"blake3"`
	Size        int64          `json:"size"`
	FirstSeen   time.Time      `json:"first_seen"`
	Occurrences []Hit          `json:"occurrences"`
}

// Content resolves a ref, the citation form.
func (s *Store) Content(ctx context.Context, cited ref.Content) (ContentDetail, error) {
	contentID, err := s.resolveRef(ctx, cited)
	if err != nil {
		return ContentDetail{}, err
	}
	d, err := one[ContentDetail](ctx, s.pool, `select c.blake3, c.size_bytes as size, c.first_seen, `+refSQL+` as ref
		from contents c where c.id = $1`, contentID)
	if err != nil {
		return d, err
	}
	places, err := s.occurrences(ctx, []int64{contentID}, 0, false, copies{previous: true})
	d.Occurrences = places[contentID]
	return d, err
}

// copies narrows the places listed for a content. under is a volume-relative
// folder; with self, the path itself counts too, as for an archive named by
// --under. previous adds entries that held the content before.
type copies struct {
	volumes  []string
	under    string
	self     bool
	ext      *string
	previous bool
}

// copiesOf keeps the places a search shows inside its own filters, so a
// search of E:\Work does not point at the copy in E:\Archive or on F:.
func copiesOf(o SearchOptions, self bool) copies {
	c := copies{under: o.Under, self: self, previous: !o.Current}
	if o.VolumeID != "" {
		c.volumes = []string{o.VolumeID}
	}
	if !self && o.Ext != "" {
		ext := searchExt(o.Ext)
		c.ext = &ext
	}
	return c
}

// occurrences lists where each content lives, present copies first, then the
// entries that held it before. presentOnly drops missing ones; c narrows them
// further.
func (s *Store) occurrences(ctx context.Context, ids []int64, except int64, presentOnly bool, c copies) (map[int64][]Hit, error) {
	q := &diskSearch{args: args{ids, except, presentOnly, c.previous}}
	where := append([]string{"e.id <> $2", "(not $3 or e.missing_scan is null)"}, q.entryFilters(c)...)
	// A previous place is the entry where it is now, with the size, time and
	// ref of its latest version that held the selected content. The versions
	// sort current before previous.
	found, err := collect[struct {
		Hit
		ContentID int64
	}](ctx, s.pool, `select places.* from (select distinct unnest($1::bigint[]) as id) selected
		cross join lateral (select `+hitColumns+`, e.version, selected.id as content_id from (
			select e.id, e.volume_id, e.kind, e.path, e.ext, e.size_bytes, e.modified_at, e.missing_scan, e.content_id,
			       '`+VersionCurrent+`' as version
			from entries e where e.content_id = selected.id
			union all
			(select distinct on (e.id) e.id, e.volume_id, e.kind, e.path, e.ext, ver.size_bytes, ver.modified_at,
			        e.missing_scan, ver.content_id, '`+VersionPrevious+`'
			 from entry_versions ver join entries e on e.id = ver.entry_id
			 where $4 and ver.content_id = selected.id and e.content_id is distinct from selected.id
			 order by e.id, ver.id desc)
		) e`+hitJoins+`
		where `+strings.Join(where, " and ")+`
		order by e.version, e.missing_scan is not null, v.label, e.path collate "C", e.id limit 100) places
		order by places.content_id, places.version, places.missing, places.volume, places.path collate "C", places.id`, q.args...)
	places := make(map[int64][]Hit)
	for _, p := range found {
		places[p.ContentID] = append(places[p.ContentID], p.Hit)
	}
	return places, err
}

// CurrentPlaces lists the entries that hold each content now, present ones
// first, for many contents in one query.
func (s *Store) CurrentPlaces(ctx context.Context, digests []content.Digest) (map[content.Digest][]Hit, error) {
	contents, err := collect[struct {
		ID     int64
		BLAKE3 content.Digest
	}](ctx, s.pool, `select id, blake3 from contents where blake3 = any($1::bytea[])`, digests)
	if err != nil {
		return nil, err
	}
	ids := make([]int64, len(contents))
	for i, c := range contents {
		ids[i] = c.ID
	}
	byID, err := s.occurrences(ctx, ids, 0, false, copies{})
	places := make(map[content.Digest][]Hit, len(contents))
	for _, c := range contents {
		places[c.BLAKE3] = byID[c.ID]
	}
	return places, err
}

// ScanInfo is one scan as `bank disk scans`, `bank disk volumes` and `bank disk skips`
// report it.
type ScanInfo struct {
	ID       int64      `json:"id"`
	VolumeID string     `json:"volume_id"`
	Volume   string     `json:"volume"`
	Root     string     `json:"root"`
	Status   string     `json:"status"`
	Started  time.Time  `json:"started"`
	Finished *time.Time `json:"finished,omitempty"`
	Error    string     `json:"error,omitempty"`
	Phases   PhaseTimes `json:"phases"`
	ScanCounts
}

const scanSQL = `select id, volume_id::text as volume_id, (select label from volumes v where v.id = scans.volume_id) as volume, root, status,
	started_at as started, finished_at as finished, error, listed, written, missing,
	skipped, hashed, hashed_bytes, duplicates, archives, members, texts, text_chars, metadata,
	json_build_object('walk', walk_ms * 1000000, 'hash', hash_ms * 1000000, 'archives', archives_ms * 1000000,
		'text', text_ms * 1000000, 'metadata', metadata_ms * 1000000) as phases from scans`

// Scans is the scan history, newest first, of one volume when volumeID is set.
func (s *Store) Scans(ctx context.Context, volumeID string, limit int) ([]ScanInfo, error) {
	return collect[ScanInfo](ctx, s.pool, scanSQL+` where $1 = '' or volume_id::text = $1 order by id desc limit $2`, volumeID, limit)
}

// LatestScan is the newest scan, of one volume when volumeID is set.
func (s *Store) LatestScan(ctx context.Context, volumeID string) (ScanInfo, error) {
	scans, err := s.Scans(ctx, volumeID, 1)
	if err == nil && len(scans) == 0 {
		err = fmt.Errorf("no scans yet: %w", ErrNotFound)
	}
	if err != nil {
		return ScanInfo{}, err
	}
	return scans[0], nil
}

func (s *Store) ScanByID(ctx context.Context, id int64) (ScanInfo, error) {
	si, err := one[ScanInfo](ctx, s.pool, scanSQL+` where id = $1`, id)
	if err != nil {
		return si, fmt.Errorf("scan %d: %w", id, err)
	}
	return si, nil
}

// VolumeSummary is one volume with what the catalogue holds for it.
type VolumeSummary struct {
	Volume
	Entries  int64     `json:"entries"`
	Files    int64     `json:"files"`
	Bytes    int64     `json:"bytes"`
	Hashed   int64     `json:"hashed"`
	Pending  int64     `json:"pending"`
	Missing  int64     `json:"missing"`
	LastScan *ScanInfo `json:"last_scan,omitempty"`
}

// KnownVolumes lists every volume the catalogue has seen.
func (s *Store) KnownVolumes(ctx context.Context) ([]Volume, error) {
	return collect[Volume](ctx, s.pool, `select `+volumeColumns+` from volumes order by label, first_seen`)
}

func (s *Store) Volumes(ctx context.Context) ([]VolumeSummary, error) {
	vols, err := collect[VolumeSummary](ctx, s.pool, `
		select `+volumeColumns+`, coalesce(e.entries, 0) as entries, coalesce(e.files, 0) as files, coalesce(e.bytes, 0)::bigint as bytes,
		       coalesce(e.hashed, 0) as hashed, coalesce(e.pending, 0) as pending, coalesce(e.missing, 0) as missing
		from volumes left join (
			select volume_id, count(*) filter (where missing_scan is null) as entries,
			       count(*) filter (where kind = 'file' and missing_scan is null) as files,
			       sum(size_bytes) filter (where kind = 'file' and missing_scan is null) as bytes,
			       count(*) filter (where hash_state = 'done' and missing_scan is null) as hashed,
			       count(*) filter (where hash_state in ('pending', 'failed') and missing_scan is null) as pending,
			       count(*) filter (where missing_scan is not null) as missing
			from entries group by volume_id) e on e.volume_id = volumes.id
		order by label, first_seen`)
	if err != nil {
		return nil, err
	}
	for i := range vols {
		if vols[i].LastScan, err = optional(s.LatestScan(ctx, vols[i].ID)); err != nil {
			return nil, err
		}
	}
	return vols, nil
}

// Dupe is one content stored in more than one place.
type Dupe struct {
	Ref    string `json:"ref"`
	Size   int64  `json:"size"`
	Copies int64  `json:"copies"`
	// Wasted is what all copies but one occupy.
	Wasted int64 `json:"wasted"`
	Places []Hit `json:"places"`
}

// Dupes lists contents with more than one present copy, largest waste first.
// sameVolume counts only copies that share a volume: copies on two backup
// disks are usually the point, copies on one disk rarely are.
func (s *Store) Dupes(ctx context.Context, minSize int64, sameVolume bool, limit int) ([]Dupe, int64, error) {
	group, volume := `c.id`, `null::text`
	if sameVolume {
		group, volume = `c.id, e.volume_id`, `e.volume_id::text`
	}
	rows, err := collect[struct {
		Dupe
		ID      int64
		Total   int64
		Volumes []string
	}](ctx, s.pool, `
		with d as (
			select c.id, `+refSQL+` as ref, c.size_bytes, `+volume+` as volume_id, count(*) as copies
			from entries e join contents c on c.id = e.content_id
			where e.missing_scan is null and c.size_bytes >= $1
			group by `+group+` having count(*) > 1
		)
		select id, ref, size_bytes as size, sum(copies)::bigint as copies, sum((copies - 1) * size_bytes)::bigint as wasted,
		       sum(sum((copies - 1) * size_bytes)) over ()::bigint as total,
		       array_agg(volume_id) filter (where volume_id is not null) as volumes
		from d group by id, ref, size_bytes
		order by wasted desc, id limit $2`, minSize, limit)
	if err != nil {
		return nil, 0, err
	}
	// Places are the copies the count is about: present ones, and with
	// sameVolume only on the volumes holding more than one.
	dupes, total := make([]Dupe, len(rows)), int64(0)
	for i, r := range rows {
		places, err := s.occurrences(ctx, []int64{r.ID}, 0, true, copies{volumes: r.Volumes})
		if err != nil {
			return nil, 0, err
		}
		dupes[i], total = r.Dupe, r.Total
		dupes[i].Places = places[r.ID]
	}
	return dupes, total, nil
}

// SkipGroup counts one reason and rule in a scan's skips.
type SkipGroup struct {
	Reason  string `json:"reason"`
	Rule    string `json:"rule,omitempty"`
	Count   int64  `json:"count"`
	Example string `json:"example"`
}

type Skip struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
	Rule   string `json:"rule,omitempty"`
	Detail string `json:"detail,omitempty"`
}

func (s *Store) SkipGroups(ctx context.Context, scanID int64) ([]SkipGroup, error) {
	return collect[SkipGroup](ctx, s.pool, `
		select reason, rule, count(*) as count, min(path) as example from skips where scan_id = $1
		group by reason, rule order by count(*) desc, reason, rule`, scanID)
}

func (s *Store) Skips(ctx context.Context, scanID int64, reason, rule string, limit int) ([]Skip, error) {
	return collect[Skip](ctx, s.pool, `
		select path, reason, rule, detail from skips
		where scan_id = $1 and ($2 = '' or reason = $2) and ($3 = '' or rule = $3)
		order by path collate "C" limit $4`, scanID, reason, rule, limit)
}

// Totals is the whole catalogue in numbers.
type Totals struct {
	Volumes      int64 `json:"volumes"`
	Entries      int64 `json:"entries"`
	Files        int64 `json:"files"`
	Bytes        int64 `json:"bytes"`
	Contents     int64 `json:"contents"`
	ContentBytes int64 `json:"content_bytes"`
	Pending      int64 `json:"pending"`
	Missing      int64 `json:"missing"`
	Archives     int64 `json:"archives"`
	Members      int64 `json:"members"`
	// Texts counts read documents by status.
	Texts     map[string]int64 `json:"texts"`
	TextChars int64            `json:"text_chars"`
	Metadata  int64            `json:"metadata"`
}

func (s *Store) Totals(ctx context.Context) (Totals, error) {
	// Entries, files and bytes count what is present; missing entries have
	// their own number. A content, and its listing or text, counts while a
	// present entry still has it.
	return one[Totals](ctx, s.pool, `
		with live as (select distinct content_id from entries where content_id is not null and missing_scan is null),
		     read as (select t.status, count(*) as n, coalesce(sum(t.chars), 0)::bigint as chars from texts t join live l using (content_id) group by t.status)
		select (select count(*) from volumes) as volumes,
		       count(*) filter (where missing_scan is null) as entries, count(*) filter (where kind = 'file' and missing_scan is null) as files,
		       coalesce(sum(size_bytes) filter (where kind = 'file' and missing_scan is null), 0)::bigint as bytes,
		       (select count(*) from live) as contents,
		       (select coalesce(sum(c.size_bytes), 0)::bigint from contents c join live l on l.content_id = c.id) as content_bytes,
		       count(*) filter (where hash_state in ('pending', 'failed') and missing_scan is null) as pending,
		       count(*) filter (where missing_scan is not null) as missing,
		       (select count(*) from archives a join live l using (content_id) where a.status <> 'not_archive') as archives,
		       (select coalesce(sum(a.members), 0)::bigint from archives a join live l using (content_id)) as members,
		       (select coalesce(json_object_agg(status, n), '{}') from read) as texts,
		       (select coalesce(sum(chars), 0)::bigint from read) as text_chars,
		       (select count(*) from metadata m join live l using (content_id)) as metadata
		from entries`)
}
