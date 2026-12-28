package scan

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"slices"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/aquitano/aqt/apps/bank/internal/client"
	"github.com/aquitano/aqt/apps/bank/internal/disks/config"
	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
	"github.com/aquitano/aqt/apps/bank/internal/disks/metadata"
	"github.com/aquitano/aqt/apps/bank/internal/disks/session"
	"github.com/aquitano/aqt/apps/bank/internal/disks/unpack"
	"github.com/aquitano/aqt/apps/bank/internal/httpapi"
	"github.com/aquitano/aqt/apps/bank/internal/server"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

// A remote scan sends its writes in batches of about batchBytes or batchOps
// operations, and at least every batchEvery while it has any.
const (
	batchBytes   = 4 << 20
	batchOps     = 5000
	batchEvery   = 5 * time.Second
	listingPart  = 10000
	archiveChunk = 5000
	// requestTimeout bounds one request, so a connection that stalls is
	// retried instead of holding the scan forever.
	requestTimeout = 5 * time.Minute
	// A request without an answer is sent again after a pause that doubles
	// from firstPause up to maxPause.
	firstPause = time.Second
	maxPause   = 30 * time.Second
	// finishAfterCancel bounds the last batch of a scan the user stopped, so
	// Ctrl+C does not wait out an outage. A scan that cannot send it goes
	// quiet, and the server ends it as interrupted.
	finishAfterCancel = 30 * time.Second
)

// Remote writes the catalogue through bank serve's API, with a client whose
// token writes. waiting hears of each request bank serve did not answer,
// before the scan sends it again.
func Remote(c *client.Client, waiting func(Wait)) Catalogue {
	return remote{c: c, waiting: waiting, clock: systemClock{}}
}

// Wait is a request that got no answer: the error, the pause before it is
// sent again, and when the scan's session on the server ends unless a
// request reaches it first.
type Wait struct {
	Err       error
	Pause     time.Duration
	OpenUntil time.Time
}

// clock is what a remote scan waits by; a test moves it without waiting.
type clock interface {
	Now() time.Time
	After(time.Duration) <-chan time.Time
}

type systemClock struct{}

func (systemClock) Now() time.Time                         { return time.Now() }
func (systemClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

type remote struct {
	c       *client.Client
	waiting func(Wait)
	clock   clock
}

func (r remote) ResolveVolume(ctx context.Context, mounted disk.Volume, forceID string, forceNew bool) (store.Volume, error) {
	mounted.Label, mounted.Root = store.CleanText(mounted.Label), store.CleanText(mounted.Root)
	return client.Call(ctx, r.c, server.ResolveDiskVolume, server.VolumeInput{Body: session.VolumeRequest{Mounted: session.MountedVolume(mounted), VolumeID: forceID, NewVolume: forceNew}})
}

func (r remote) StartScan(ctx context.Context, v store.Volume, root string) (*remoteScan, error) {
	// Postgres refuses such a root, so a scan in process stops here too.
	if !utf8.ValidString(root) {
		return nil, fmt.Errorf("%q is not valid Unicode, so the catalogue cannot record it as a scan root", root)
	}
	started, err := client.Call(ctx, r.c, server.StartDiskScan, server.StartInput{Body: session.ScanStart{VolumeID: v.ID, Root: root}})
	if err != nil {
		return nil, err
	}
	alive, stop := context.WithCancel(context.WithoutCancel(ctx))
	s := &remoteScan{c: r.c, id: started.ScanID, lastFlush: time.Now(),
		idle: time.Duration(started.IdleSeconds) * time.Second, waiting: r.waiting, clock: r.clock,
		reusable: map[int64]bool{}, linked: map[linkStamp]bool{}, listed: map[int64]bool{}, stop: stop}
	s.answered()
	go s.keepAlive(alive, max(time.Duration(started.KeepAliveSeconds)*time.Second, time.Second))
	return s, nil
}

type remoteScan struct {
	c     *client.Client
	id    int64
	holds func(string, int64) bool

	// idle is how long the server keeps the session open without a request;
	// lastAnswer is when one last got an answer, in the clock's nanoseconds.
	idle       time.Duration
	lastAnswer atomic.Int64
	waiting    func(Wait)
	clock      clock

	// counts are the server's as of the last batch. skipped and members are
	// what this side added since, so progress moves between batches.
	counts       store.ScanCounts
	skipped      int64
	members      int64
	finalMembers int64

	seq       int64
	ops       []session.Op
	size      int
	lastFlush time.Time
	folders   int64

	// reusable are pending files whose page said a link holds their digest.
	// linked are the stamps of links this scan gave a digest.
	reusable map[int64]bool
	linked   map[linkStamp]bool
	// listed are the contents this scan sent a finished listing for.
	listed map[int64]bool

	// stop ends the keepalives.
	stop context.CancelFunc
}

type linkStamp struct{ fileID, size, modified, changed int64 }

func (s *remoteScan) ID() int64 { return s.id }

func (s *remoteScan) Counts() store.ScanCounts {
	c := s.counts
	c.Skipped += s.skipped
	c.Members += s.members
	return c
}

func (s *remoteScan) answered() { s.lastAnswer.Store(s.clock.Now().UnixNano()) }

func (s *remoteScan) keepAlive(ctx context.Context, every time.Duration) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			attempt, cancel := context.WithTimeout(ctx, every)
			if _, err := client.Call(attempt, s.c, server.KeepDiskScanAlive, server.ScanIDInput{ID: s.id}); err == nil {
				s.answered()
			}
			cancel()
		}
	}
}

// queue appends an operation to the batch being built, which is sent first
// when the operation would take it past batchBytes.
func (s *remoteScan) queue(ctx context.Context, op session.Op) error {
	encoded, err := json.Marshal(op)
	if err != nil {
		return err
	}
	if len(s.ops) > 0 && s.size+len(encoded) > batchBytes {
		if err := s.flush(ctx); err != nil {
			return err
		}
	}
	s.ops = append(s.ops, op)
	s.size += len(encoded)
	return nil
}

func (s *remoteScan) MaybeCommit(ctx context.Context) error {
	if len(s.ops) >= batchOps || s.size >= batchBytes || len(s.ops) > 0 && time.Since(s.lastFlush) >= batchEvery {
		return s.flush(ctx)
	}
	return nil
}

func (s *remoteScan) Commit(ctx context.Context) error { return s.flush(ctx) }

// flush sends the batch built so far. It stays queued until the server
// answers, so the next attempt sends it again under the same number.
func (s *remoteScan) flush(ctx context.Context) error {
	if len(s.ops) == 0 {
		return nil
	}
	res, err := s.send(ctx, session.Batch{Seq: s.seq + 1, Ops: s.ops})
	if err != nil {
		return err
	}
	s.applied(res)
	return nil
}

func (s *remoteScan) applied(res session.BatchResult) {
	s.seq++
	s.ops, s.size, s.lastFlush = nil, 0, time.Now()
	s.counts, s.skipped = res.Counts, 0
	s.members -= s.finalMembers
	s.finalMembers = 0
}

// send delivers a batch: again with answers while the server has questions,
// and again unchanged when the connection fails, which the batch's number
// makes harmless.
func (s *remoteScan) send(ctx context.Context, b session.Batch) (session.BatchResult, error) {
	answered := map[store.Location]bool{}
	for {
		res, err := retry(ctx, s, func(ctx context.Context) (session.BatchResult, error) {
			return client.Call(ctx, s.c, server.WriteDiskScan, server.BatchInput{ID: s.id, Body: b})
		})
		if err != nil || len(res.Questions) == 0 {
			return res, err
		}
		for _, q := range res.Questions {
			if answered[q] {
				return res, fmt.Errorf("bank serve asked again whether %s holds file %d", q.Path, q.FileID)
			}
			answered[q] = true
			b.Answers = append(b.Answers, session.HoldsAnswer{Location: q, Holds: s.holds(q.Path, q.FileID)})
		}
	}
}

// retry repeats a call whose connection failed or stalled for as long as the
// scan's session can still be open on the server, so a scan outlasts a lost
// connection. A call the server answered, even with an error, is not repeated.
func retry[T any](ctx context.Context, s *remoteScan, call func(context.Context) (T, error)) (T, error) {
	for pause := firstPause; ; pause = min(2*pause, maxPause) {
		attemptCtx, cancel := context.WithTimeout(ctx, requestTimeout)
		v, err := call(attemptCtx)
		cancel()
		if err == nil {
			s.answered()
			return v, nil
		}
		if ctx.Err() != nil || !errors.As(err, new(net.Error)) && !errors.Is(err, io.ErrUnexpectedEOF) {
			return v, err
		}
		openUntil := time.Unix(0, s.lastAnswer.Load()).Add(s.idle)
		left := openUntil.Sub(s.clock.Now())
		if left <= 0 {
			return v, fmt.Errorf("bank serve has not answered for %s, after which it ends scan %d as interrupted: %w", s.idle, s.id, err)
		}
		pause = min(pause, left)
		s.waiting(Wait{Err: err, Pause: pause, OpenUntil: openUntil})
		select {
		case <-ctx.Done():
			return v, err
		case <-s.clock.After(pause):
		}
	}
}

// Finish ends the scan and says how many files below its root still wait for a hash.
func (s *remoteScan) Finish(ctx context.Context, status string, phases store.PhaseTimes, failure error) (int64, error) {
	stopped := ctx.Err() != nil
	ctx = context.WithoutCancel(ctx)
	if stopped {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, finishAfterCancel)
		defer cancel()
	}
	s.stop()
	finish := &session.FinishRequest{Status: status, Phases: phases}
	if failure != nil {
		finish.Error = store.CleanText(failure.Error())
	}
	res, err := s.send(ctx, session.Batch{Seq: s.seq + 1, Ops: s.ops, Finish: finish})
	if err == nil && !res.Finished {
		// The batch had been applied and its answer lost; finish after it.
		s.applied(res)
		res, err = s.send(ctx, session.Batch{Seq: s.seq + 1, Finish: finish})
	}
	if err != nil {
		return 0, err
	}
	s.applied(res)
	return res.Pending, nil
}

func (s *remoteScan) Skip(entryPath, reason, rule, detail string) {
	s.ops = append(s.ops, session.Op{Skip: &session.ScanSkip{Path: store.CleanText(entryPath), Reason: reason, Rule: rule,
		Detail: store.CleanText(detail)}})
	s.size += len(entryPath) + len(detail) + 64
	s.skipped++
}

func (s *remoteScan) SetStatus(ctx context.Context, status string) error {
	return s.queue(ctx, session.Op{Status: status})
}

// ApplyListing queues the listing and answers with the folders it names,
// numbered for the folder's own listing. The server asks for holds when it
// applies the listing.
func (s *remoteScan) ApplyListing(ctx context.Context, parent *store.Dir, listed []store.Listed, keep map[string]bool, complete bool,
	holds func(string, int64) bool) ([]store.Dir, error) {
	s.holds = holds
	l := session.FolderListing{Complete: complete}
	if parent != nil {
		l.Folder = parent.ID
	}
	var dirs []store.Dir
	for _, e := range listed {
		entry := session.ListedEntry{Name: []byte(e.Name), Kind: e.Kind, FileID: e.FileID, Size: e.Size, Created: e.Created,
			Modified: e.Modified, Accessed: e.Accessed, Changed: e.Changed, Attributes: e.Attributes, HashState: e.HashState}
		if e.Kind == "dir" {
			s.folders++
			entry.Folder = s.folders
			dir := store.Dir{ID: s.folders}
			if parent != nil {
				dir.Path = parent.Path + "/" + store.CleanText(e.Name)
			}
			dirs = append(dirs, dir)
		}
		l.Entries = append(l.Entries, entry)
	}
	for _, name := range slices.Sorted(maps.Keys(keep)) {
		l.Keep = append(l.Keep, []byte(name))
	}
	for len(l.Entries) > listingPart {
		part := session.FolderListing{Folder: l.Folder, Entries: l.Entries[:listingPart], More: true}
		l.Entries = l.Entries[listingPart:]
		if err := s.queue(ctx, session.Op{Listing: &part}); err != nil {
			return nil, err
		}
	}
	return dirs, s.queue(ctx, session.Op{Listing: &l})
}

// SetGitRemote rides on the folder's listing, which the driver queued just
// before.
func (s *remoteScan) SetGitRemote(_ context.Context, dir store.Dir, remote string) error {
	if len(s.ops) > 0 {
		if l := s.ops[len(s.ops)-1].Listing; l != nil && l.Folder == dir.ID && !l.More {
			remote = store.CleanText(remote)
			l.GitRemote = &remote
			return nil
		}
	}
	return fmt.Errorf("%s: the git remote has no listing to go with", dir.Path)
}

func (s *remoteScan) QueueHardLinkHashes(ctx context.Context) error {
	return s.queue(ctx, session.Op{HardLinks: true})
}

// ask reads from the catalogue, after sending the writes the answer depends
// on.
func ask[I, O any](ctx context.Context, s *remoteScan, op httpapi.Op[I, O], in I) (O, error) {
	if err := s.flush(ctx); err != nil {
		var zero O
		return zero, err
	}
	return retry(ctx, s, func(ctx context.Context) (O, error) { return client.Call(ctx, s.c, op, in) })
}

func work[T any](ctx context.Context, s *remoteScan, op httpapi.Op[server.WorkInput, session.Work[T]], r session.WorkRequest) (session.Work[T], error) {
	return ask(ctx, s, op, server.WorkInput{ID: s.id, Body: r})
}

func (s *remoteScan) PendingTotals(ctx context.Context) (int64, int64, error) {
	w, err := work(ctx, s, server.ListDiskScanHashWork, session.WorkRequest{Count: true})
	return w.Total, w.Bytes, err
}

func (s *remoteScan) NextPending(ctx context.Context, after store.Pending, limit int) ([]store.Pending, error) {
	w, err := work(ctx, s, server.ListDiskScanHashWork, session.WorkRequest{AfterPath: after.Path, AfterID: after.ID, Limit: limit})
	page := make([]store.Pending, len(w.Items))
	for i, h := range w.Items {
		page[i] = h.Pending
		if h.Reusable {
			s.reusable[h.ID] = true
		}
	}
	return page, err
}

func (s *remoteScan) SetContent(ctx context.Context, p store.Pending, digest [32]byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if stamp, ok := stampOf(p); ok && p.Linked {
		s.linked[stamp] = true
	}
	return s.queue(ctx, session.Op{Hash: &session.HashResult{File: p, Digest: digest}})
}

func stampOf(p store.Pending) (linkStamp, bool) {
	if p.PhysicalFileID == nil || p.Modified == nil || p.Changed == nil {
		return linkStamp{}, false
	}
	return linkStamp{fileID: *p.PhysicalFileID, size: p.Size, modified: p.Modified.UnixMicro(), changed: p.Changed.UnixMicro()}, true
}

// ReuseContent takes a link's digest when ReuseContent in process would: the
// page said a trusted link holds it, or this scan gave one a digest under the
// same stamp before. Either holds until the server applies it unless
// something outside the scan writes the entries meanwhile. The driver has
// matched p to the file it holds.
func (s *remoteScan) ReuseContent(ctx context.Context, p store.Pending, _ disk.Entry) (bool, error) {
	reusable := s.reusable[p.ID]
	delete(s.reusable, p.ID)
	stamp, ok := stampOf(p)
	if !ok || !reusable && !s.linked[stamp] {
		return false, nil
	}
	s.linked[stamp] = true
	return true, s.queue(ctx, session.Op{Reuse: &session.LinkReuse{File: p, Modified: *p.Modified, Changed: *p.Changed}})
}

func (s *remoteScan) HashFailed(ctx context.Context, p store.Pending, failure error) error {
	s.skipped++
	return s.queue(ctx, session.Op{HashFailed: &session.HashFailure{File: p, Error: store.CleanText(failure.Error())}})
}

func (s *remoteScan) SkipHash(ctx context.Context, p store.Pending, reason, rule, detail string) error {
	s.skipped++
	return s.queue(ctx, session.Op{SkipHash: &session.HashSkip{File: p, Reason: reason, Rule: rule, Detail: store.CleanText(detail)}})
}

func (s *remoteScan) RebuildContent(ctx context.Context) error {
	return s.queue(ctx, session.Op{Rebuild: true})
}

func archiveWork(ranges []config.ArchiveRange, unpackMaxBytes int64) session.WorkRequest {
	r := session.WorkRequest{UnpackMaxBytes: unpackMaxBytes, Ranges: make([]session.ArchivePolicyRange, len(ranges))}
	for i, p := range ranges {
		r.Ranges[i] = session.ArchivePolicyRange(p)
	}
	return r
}

func (s *remoteScan) ArchiveTotals(ctx context.Context, ranges []config.ArchiveRange, unpackMaxBytes int64) (int64, error) {
	r := archiveWork(ranges, unpackMaxBytes)
	r.Count = true
	w, err := work(ctx, s, server.ListDiskScanArchiveWork, r)
	return w.Total, err
}

func (s *remoteScan) NextArchives(ctx context.Context, after store.PendingArchive, limit int, ranges []config.ArchiveRange,
	unpackMaxBytes int64) ([]store.PendingArchive, error) {
	r := archiveWork(ranges, unpackMaxBytes)
	r.AfterPath, r.AfterID, r.Limit = after.Path, after.ID, limit
	w, err := work(ctx, s, server.ListDiskScanArchiveWork, r)
	return w.Items, err
}

// StartListing trusts the page the archive came from, which said its content
// needs a listing, unless this scan listed that content since; then it asks.
func (s *remoteScan) StartListing(ctx context.Context, contentID int64, depth int, unpackMaxBytes int64) (*remoteListing, error) {
	if s.listed[contentID] {
		check := session.ListingCheck{ContentID: contentID, Depth: depth, UnpackMaxBytes: unpackMaxBytes}
		n, err := ask(ctx, s, server.CheckDiskScanListing, server.ListingInput{ID: s.id, Body: check})
		if err != nil || !n.Needed {
			return nil, err
		}
	}
	return &remoteListing{s: s, chunk: session.ArchiveChunk{ContentID: contentID, Depth: depth, UnpackMaxBytes: unpackMaxBytes}}, nil
}

// remoteListing sends members in chunks. The server keeps them aside and
// applies the listing in one transaction when the outcome arrives.
type remoteListing struct {
	s       *remoteScan
	chunk   session.ArchiveChunk
	members int64
	sent    bool
}

func (l *remoteListing) Add(ctx context.Context, m unpack.Member) error {
	m.Path, m.Name = store.CleanText(m.Path), store.CleanText(m.Name)
	// A tar header can claim any year; JSON and Postgres stop at 9999.
	if y := m.Modified.Year(); y < 1 || y > 9999 {
		m.Modified = time.Time{}
	}
	l.chunk.Members = append(l.chunk.Members, session.ArchiveMember(m))
	l.members++
	l.s.members++
	if len(l.chunk.Members) < archiveChunk {
		return nil
	}
	chunk := l.chunk
	l.chunk.Members, l.sent = nil, true
	return l.s.queue(ctx, session.Op{Archive: &chunk})
}

func (l *remoteListing) Finish(ctx context.Context, res unpack.Result) error {
	res.Detail = store.CleanText(res.Detail)
	chunk := l.chunk
	chunk.Outcome = (*session.ArchiveOutcome)(&res)
	if err := l.s.queue(ctx, session.Op{Archive: &chunk}); err != nil {
		return err
	}
	l.s.finalMembers += l.members
	l.s.listed[chunk.ContentID] = true
	return nil
}

func (l *remoteListing) Abort(context.Context) {
	l.s.members -= l.members
	if l.sent {
		l.s.ops = append(l.s.ops, session.Op{Archive: &session.ArchiveChunk{ContentID: l.chunk.ContentID, Abort: true}})
	}
}

func (s *remoteScan) ArchivePart(ctx context.Context, path string) (store.Stamp, error) {
	stamp, err := ask(ctx, s, server.GetDiskScanArchivePart, server.PartInput{ID: s.id, Body: session.ArchivePartRequest{Path: path}})
	if e, ok := errors.AsType[*client.Error](err); ok && e.Tag == "NotFound" {
		return stamp, notFound{e}
	}
	return stamp, err
}

// notFound is the server's NotFound as the catalogue's own.
type notFound struct{ cause error }

func (e notFound) Error() string      { return e.cause.Error() }
func (notFound) Is(target error) bool { return target == store.ErrNotFound }

func (s *remoteScan) TextTotals(ctx context.Context, exts []string) (int64, error) {
	w, err := work(ctx, s, server.ListDiskScanTextWork, session.WorkRequest{Count: true, Extensions: exts})
	return w.Total, err
}

func (s *remoteScan) NextTexts(ctx context.Context, after store.PendingText, exts []string, limit int) ([]store.PendingText, error) {
	w, err := work(ctx, s, server.ListDiskScanTextWork, session.WorkRequest{AfterPath: after.Path, AfterID: after.ID, Limit: limit, Extensions: exts})
	return w.Items, err
}

func (s *remoteScan) SetText(ctx context.Context, contentID int64, t store.DocumentText) error {
	t.Detail, t.Text = store.CleanText(t.Detail), store.CleanText(t.Text)
	return s.queue(ctx, session.Op{Text: &session.DocumentResult{ContentID: contentID, Text: t}})
}

func (s *remoteScan) MetadataTotals(ctx context.Context) (int64, error) {
	w, err := work(ctx, s, server.ListDiskScanMetadataWork, session.WorkRequest{Count: true})
	return w.Total, err
}

func (s *remoteScan) NextMetadata(ctx context.Context, after store.ContentFile, limit int) ([]store.ContentFile, error) {
	w, err := work(ctx, s, server.ListDiskScanMetadataWork, session.WorkRequest{AfterPath: after.Path, AfterID: after.ID, Limit: limit})
	page := make([]store.ContentFile, len(w.Items))
	for i, m := range w.Items {
		page[i] = store.ContentFile{ID: m.ID, Path: m.Path, ContentID: m.ContentID, Size: m.Size, Stamp: m.Stamp}
	}
	return page, err
}

func (s *remoteScan) SetMetadata(ctx context.Context, contentID int64, result metadata.Result) error {
	result.Detail = store.CleanText(result.Detail)
	return s.queue(ctx, session.Op{Metadata: &session.MetadataResult{ContentID: contentID, Result: session.ExifResult(result)}})
}
