package gmail

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"sync"

	"golang.org/x/sync/errgroup"

	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/importer"
	"github.com/aquitano/aqt/apps/bank/internal/ingest"
	"github.com/aquitano/aqt/apps/bank/internal/sources/eml"
	"github.com/aquitano/aqt/apps/bank/internal/store"
)

type SyncResult struct {
	Mode        string `json:"mode"` // "backfill" or "incremental"
	Inserted    int64  `json:"inserted"`
	Duplicates  int64  `json:"duplicates"`
	Attachments int64  `json:"attachments"`
	// Failed counts messages that could not be fetched or stored for a reason
	// that may pass: an API 5xx, a rate limit, a transient network error. Any
	// of these holds the sync checkpoint back so the next run retries.
	Failed int64 `json:"failed"`
	// Quarantined counts messages Gmail will never serve again — deleted
	// between listing and fetch, or permanently malformed. They are recorded
	// in the sync state so they stop pinning the checkpoint.
	Quarantined    int64    `json:"quarantined"`
	QuarantinedIDs []string `json:"quarantined_ids,omitempty"`
}

type syncState struct {
	HistoryID string `json:"history_id"`
	// Quarantined maps a message id to why it can never be fetched. Without
	// it a single 404 pins the checkpoint forever: the id is gone from the
	// mailbox, so every later run repeats the same backfill or history delta
	// and fails on the same message again.
	Quarantined map[string]string `json:"quarantined,omitempty"`
}

var fetchWorkers = 8 // messages.get costs 5 quota units at 250 units/s/user

// Sync pulls new mail. First run (or full=true) walks the whole mailbox;
// afterwards it uses history.list deltas. Both paths are idempotent, so an
// interrupted backfill just resumes on the next run. Each message is imported
// through target as one eml input.
func Sync(ctx context.Context, target importer.Target, dataDir string, full bool) (SyncResult, error) {
	c, err := newClient(ctx, dataDir)
	if err != nil {
		return SyncResult{}, err
	}
	return runSync(ctx, c, target, full)
}

// runSync is Sync with the API client already built, which is the seam the
// tests use to drive both modes against a stub Gmail.
func runSync(ctx context.Context, c *client, target importer.Target, full bool) (SyncResult, error) {
	state, err := loadState(ctx, target.Store)
	if err != nil {
		return SyncResult{}, err
	}
	res := SyncResult{Mode: "incremental"}
	var ids []string
	var historyID string
	expired := false
	if !full && state.HistoryID != "" {
		ids, historyID, err = c.listHistory(ctx, state.HistoryID)
		if expired = errors.Is(err, errNotFound); expired {
			fmt.Fprintln(os.Stderr, "bank: gmail history expired, falling back to a full mailbox walk (dedup makes this safe)")
		} else if err != nil {
			return SyncResult{}, err
		}
	}
	if full || expired || state.HistoryID == "" {
		res.Mode, state.HistoryID = "backfill", ""
		// Snapshot the history id before listing: anything that arrives during
		// the walk is covered by the next incremental run.
		prof, err := c.profile(ctx)
		if err != nil {
			return res, err
		}
		if ids, err = c.listMessageIDs(ctx); err != nil {
			return res, err
		}
		historyID = prof.HistoryID
		fmt.Fprintf(os.Stderr, "bank: gmail backfill for %s: %d messages\n", prof.EmailAddress, len(ids))
	}

	err = fetchAll(ctx, c, target, ids, state, &res)
	// Advancing the checkpoint past a message that may yet succeed would lose
	// it forever, because it never reappears in a later history delta. The
	// quarantine is saved either way, so no later run fetches dead mail again.
	aborted := err != nil
	if res.Failed > 0 {
		err = errors.Join(err, fmt.Errorf("%d messages failed; sync state not advanced, next run will retry them", res.Failed))
	}
	if err == nil && historyID != "" {
		state.HistoryID = historyID
	}
	if !aborted || res.Quarantined > 0 {
		err = errors.Join(err, saveState(context.WithoutCancel(ctx), target.Store, state))
	}
	return res, err
}

func fetchAll(ctx context.Context, c *client, target importer.Target, ids []string, state *syncState, res *SyncResult) error {
	var mu sync.Mutex // guards state.Quarantined and res
	done := 0
	quarantine := func(id, reason string) {
		mu.Lock()
		defer mu.Unlock()
		if state.Quarantined == nil {
			state.Quarantined = map[string]string{}
		}
		state.Quarantined[id] = reason
		res.Quarantined++
		res.QuarantinedIDs = append(res.QuarantinedIDs, id)
	}
	// Workers add to the quarantine while the loop below still dispatches.
	dead := maps.Clone(state.Quarantined)

	g, ctx := errgroup.WithContext(ctx)
	g.SetLimit(fetchWorkers)
	for _, id := range ids {
		if _, gone := dead[id]; gone {
			continue
		}
		g.Go(func() error {
			defer func() {
				mu.Lock()
				defer mu.Unlock()
				if done++; done%500 == 0 {
					fmt.Fprintf(os.Stderr, "bank: gmail %d/%d\n", done, len(ids))
				}
			}()
			msg, err := c.getRaw(ctx, id)
			if errors.Is(err, errNotFound) {
				quarantine(id, "gone from the mailbox (404)")
				return nil
			}
			if err != nil {
				fmt.Fprintf(os.Stderr, "bank: gmail message %s: %v\n", id, err)
				mu.Lock()
				defer mu.Unlock()
				res.Failed++
				return nil
			}
			options, err := json.Marshal(eml.EMLOptions{Source: "gmail", ExternalID: msg.ID, ThreadID: msg.ThreadID, SentAt: msg.InternalDate})
			if err != nil {
				return err
			}
			raw, err := importer.Import(ctx, target, "eml", msg.ID+".eml", bytes.NewReader(msg.Raw), options)
			if fail.IsOp(err) {
				return err
			}
			if err == nil && raw.Report.Issues[ingest.Rejected] > 0 {
				err = rejection(raw.Report)
			}
			if err != nil {
				// The raw input is stored; re-fetching will produce the same
				// unparseable message, so retrying forever helps nobody.
				quarantine(id, "unparseable: "+err.Error())
				fmt.Fprintf(os.Stderr, "bank: gmail message %s quarantined: %v\n", id, err)
				return nil
			}
			mu.Lock()
			defer mu.Unlock()
			res.Inserted += int64(raw.Report.Inserted)
			res.Duplicates += int64(raw.Report.Duplicates + raw.Report.Retired)
			res.Attachments += int64(raw.Report.Attachments)
			return nil
		})
	}
	err := g.Wait()
	slices.Sort(res.QuarantinedIDs)
	return err
}

func rejection(report ingest.Report) error {
	for _, issue := range report.Details {
		if issue.Kind == ingest.Rejected {
			return errors.New(issue.Detail)
		}
	}
	return errors.New("rejected by the eml source")
}

func loadState(ctx context.Context, st *store.Store) (*syncState, error) {
	state := &syncState{}
	raw, err := st.GetSyncState(ctx, "gmail")
	if err != nil {
		return nil, err
	}
	if raw != nil {
		if err := json.Unmarshal(raw, state); err != nil {
			return nil, fmt.Errorf("gmail sync state: %w", err)
		}
	}
	return state, nil
}

func saveState(ctx context.Context, st *store.Store, state *syncState) error {
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return st.SetSyncState(ctx, "gmail", raw)
}
