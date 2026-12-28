// Package session keeps the scans that run on the machine with the disks and
// write the catalogue through bank serve's API. Such a scan sends its work in
// numbered batches; between them its session holds the volume's lock and the
// scan's place, and each batch is applied by the same store code a scan in
// this process calls.
package session

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

// IdleTimeout is how long a session waits for its scan's next request. It
// outlasts a laptop's sleep or a lost Wi-Fi connection, which the scan waits
// out by sending its request again, so the scan carries on in its session.
const IdleTimeout = 30 * time.Minute

// KeepAlive is how often a scan reports while it sends nothing else, such as
// while it hashes one large file for minutes. A session that missed two is
// presumed gone: a new scan of its volume replaces it instead of waiting for
// IdleTimeout.
const KeepAlive = time.Minute

// ErrNotOpen means a request named a scan that has no open session.
var ErrNotOpen = errors.New("not open")

type Manager struct {
	store     *store.Store
	spool     string
	idle      time.Duration
	keepAlive time.Duration

	mu       sync.Mutex
	sessions map[int64]*session
	closed   bool
}

// New keeps sessions on st and spools archive listings that span batches in
// spool, a directory created when first needed.
func New(st *store.Store, spool string) *Manager {
	return &Manager{store: st, spool: spool, idle: IdleTimeout, keepAlive: KeepAlive, sessions: map[int64]*session{}}
}

type session struct {
	mu    sync.Mutex
	sc    *store.Scan
	spool string
	seen  atomic.Int64
	// idle expires the session once no request has restarted it for the
	// manager's idle time.
	idle *time.Timer
	// ended is the status the scan ended with; empty while it is open.
	ended string
	seq   int64
	last  BatchResult

	// folders are the folders named by a listing and not listed yet.
	folders map[int64]store.Dir
	// parts holds the entries of folders whose listing spans batches.
	parts map[int64][]ListedEntry
	// answers are the client's for the batch being applied, asked what the
	// batch needs and has no answer for.
	answers map[store.Location]bool
	asked   []store.Location

	spools map[int64]*spool
}

func (m *Manager) touch(s *session) {
	s.seen.Store(time.Now().UnixNano())
	s.idle.Reset(m.idle)
}

func (s *session) quiet() time.Duration { return time.Since(time.Unix(0, s.seen.Load())) }

func (m *Manager) Resolve(ctx context.Context, r VolumeRequest) (store.Volume, error) {
	return m.store.ResolveVolume(ctx, disk.Volume(r.Mounted), r.VolumeID, r.NewVolume)
}

// Start opens a scan of a folder of a resolved volume. Only one scan of a
// volume runs at a time, here or in any other process; an open session of the
// volume that missed two keepalives ends as interrupted to make way.
func (m *Manager) Start(ctx context.Context, r ScanStart) (StartedScan, error) {
	if r.Root != "" && (!strings.HasPrefix(r.Root, "/") || strings.HasSuffix(r.Root, "/")) {
		return StartedScan{}, fail.Invalidf("root %q is not empty or a volume-relative folder such as /Files", r.Root)
	}
	v, err := m.store.Volume(ctx, r.VolumeID)
	if err != nil {
		return StartedScan{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return StartedScan{}, errors.New("bank serve is stopping")
	}
	m.replaceQuiet(v.ID)
	sc, err := m.store.StartScan(ctx, v, r.Root)
	if err != nil {
		return StartedScan{}, err
	}
	s := &session{sc: sc, spool: m.spool, folders: map[int64]store.Dir{}, parts: map[int64][]ListedEntry{},
		answers: map[store.Location]bool{}, spools: map[int64]*spool{}}
	s.idle = time.AfterFunc(m.idle, func() { m.expire(s) })
	m.touch(s)
	if len(m.sessions) == 0 {
		// No open scan spools anything, so whatever is there was left by one
		// that stopped without cleaning up.
		leftovers, _ := filepath.Glob(filepath.Join(m.spool, "scan-archive-*"))
		for _, f := range leftovers {
			_ = os.Remove(f)
		}
	}
	m.sessions[sc.ID] = s
	return StartedScan{ScanID: sc.ID, IdleSeconds: int(m.idle / time.Second), KeepAliveSeconds: int(m.keepAlive / time.Second)}, nil
}

// replaceQuiet ends the open sessions of a volume whose scan missed two
// keepalives, so a scan restarted after its client crashed or lost the
// connection is not refused until the session's idle time runs out. A
// session busy with a request is left alone. The caller holds m.mu.
func (m *Manager) replaceQuiet(volumeID string) {
	for _, s := range m.sessions {
		quiet := s.quiet()
		if s.sc.Volume.ID != volumeID || quiet <= 2*m.keepAlive || !s.mu.TryLock() {
			continue
		}
		err := s.end("interrupted", fmt.Errorf("the scanning machine sent nothing for %s, and a new scan of the volume started", quiet.Round(time.Second)))
		if err != nil {
			slog.Error("end a quiet scan", "scan", s.sc.ID, "error", err)
		}
		s.mu.Unlock()
	}
}

// Touch keeps a session open while its scan reads a file for a long time.
func (m *Manager) Touch(id int64) error {
	s, err := m.session(id)
	if err == nil {
		m.touch(s)
	}
	return err
}

func (m *Manager) session(id int64) (*session, error) {
	m.mu.Lock()
	s := m.sessions[id]
	m.mu.Unlock()
	if s == nil {
		return nil, fmt.Errorf("scan %d is %w: it finished, failed, or sent nothing for %s", id, ErrNotOpen, m.idle)
	}
	return s, nil
}

// use runs one request of a session's scan, after the requests before it.
func use[T any](m *Manager, id int64, request func(*session) (T, error)) (T, error) {
	var zero T
	s, err := m.session(id)
	if err != nil {
		return zero, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended != "" {
		return zero, fmt.Errorf("scan %d is %w: it ended as %s", id, ErrNotOpen, s.ended)
	}
	m.touch(s)
	defer m.touch(s)
	return request(s)
}

// Apply applies a batch and commits it, or answers it again when it was
// applied already. A batch that fails ends its scan as failed, as an error
// ends a scan in process. The batch runs to its end even when the client
// goes away meanwhile, so the client can send it again and learn the result.
func (m *Manager) Apply(ctx context.Context, id int64, b Batch) (BatchResult, error) {
	ctx = context.WithoutCancel(ctx)
	s, err := m.session(id)
	if err != nil {
		return BatchResult{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case b.Seq == s.seq && s.seq > 0:
		return s.last, nil
	case s.ended != "":
		return BatchResult{}, fmt.Errorf("scan %d is %w: it ended as %s", id, ErrNotOpen, s.ended)
	case b.Seq != s.seq+1:
		return BatchResult{}, fail.Invalidf("batch %d cannot follow batch %d", b.Seq, s.seq)
	}
	m.touch(s)
	defer m.touch(s)
	res, err := s.apply(ctx, b)
	if err != nil {
		return BatchResult{}, errors.Join(err, s.end("failed", err))
	}
	return res, nil
}

// end closes the session's scan with status and the failure that caused it,
// which the scan records.
func (s *session) end(status string, failure error) error {
	if s.ended != "" {
		return nil
	}
	s.ended = status
	s.dropSpools()
	return s.sc.Finish(context.Background(), status, failure)
}

// expire ends a scan whose client went quiet, as interrupted: the same status
// a scan killed in process gets from the next scan of its volume. An ended
// session stays until then too, so a client whose answer to its last batch was
// lost can ask again. A request in flight restarts the timer when it is done.
func (m *Manager) expire(s *session) {
	if !s.mu.TryLock() {
		return
	}
	defer s.mu.Unlock()
	if s.quiet() < m.idle {
		return
	}
	if err := s.end("interrupted", fmt.Errorf("the scanning machine sent nothing for %s", m.idle)); err != nil {
		slog.Error("end an idle scan", "scan", s.sc.ID, "error", err)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.sessions, s.sc.ID)
}

// Close ends every open scan as interrupted, after the requests in flight.
// bank serve calls it once its HTTP server has drained.
func (m *Manager) Close() error {
	m.mu.Lock()
	m.closed = true
	sessions := slices.Collect(maps.Values(m.sessions))
	clear(m.sessions)
	m.mu.Unlock()
	var errs []error
	for _, s := range sessions {
		s.mu.Lock()
		s.idle.Stop()
		errs = append(errs, s.end("interrupted", errors.New("bank serve stopped")))
		s.mu.Unlock()
	}
	return errors.Join(errs...)
}
