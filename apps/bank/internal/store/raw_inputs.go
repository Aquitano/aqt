package store

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/aquitano/aqt/apps/bank/internal/content"
	"github.com/aquitano/aqt/apps/bank/internal/ingest"
	"github.com/aquitano/aqt/apps/bank/internal/page"
)

// RawInput is one stored input and the outcome of its latest import.
type RawInput struct {
	ID         int64           `json:"id"`
	Kind       string          `json:"kind"`
	Name       string          `json:"name"`
	BLAKE3     content.Digest  `json:"blake3"`
	SizeBytes  int64           `json:"size_bytes"`
	Options    json.RawMessage `json:"options"`
	ReceivedAt time.Time       `json:"received_at"`
	FinishedAt *time.Time      `json:"finished_at"`
	// Status is running, complete, gaps or failed. An input that stays
	// running was interrupted.
	Status string        `json:"status"`
	Report ingest.Report `json:"report"`
	Error  string        `json:"error"`
}

// AddRawInput records an input whose bytes are already in the blob store and
// marks it running. The same bytes under the same name and options are the
// same input, so importing them again reruns that row.
func (s *Store) AddRawInput(ctx context.Context, kind, name string, d content.Digest, size int64, options json.RawMessage) (int64, error) {
	return inTx(ctx, s, func(tx pgx.Tx) (int64, error) {
		contentID, err := upsertContent(ctx, tx, d, size)
		if err != nil {
			return 0, err
		}
		return value[int64](ctx, tx, `insert into raw_inputs (kind, content_id, name, options) values ($1, $2, $3, $4)
			on conflict (kind, content_id, name, options) do update
			set status = 'running', finished_at = null, report = '{}', error = ''
			returning id`, kind, contentID, CleanText(name), options)
	})
}

// FinishRawInput records an import's outcome on its input.
func (s *Store) FinishRawInput(ctx context.Context, id int64, report ingest.Report, importErr error) error {
	status, problem := report.Status(), ""
	if importErr != nil {
		status, problem = "failed", CleanText(importErr.Error())
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	_, err := s.pool.Exec(ctx, `update raw_inputs set finished_at = now(), status = $2, report = $3, error = $4 where id = $1`,
		id, status, report, problem)
	return err
}

// An input that has not finished stores no report, and callers read an empty one.
const rawInputSQL = `select r.id, r.kind, r.name, c.blake3, c.size_bytes, r.options, r.received_at, r.finished_at, r.status, r.error,
	'{"issues":{},"details":[]}'::jsonb || r.report as report
	from raw_inputs r join contents c on c.id = r.content_id `

// RawInputs lists inputs newest first, before an id when before is set.
func (s *Store) RawInputs(ctx context.Context, before int64, limit int) ([]RawInput, error) {
	return collect[RawInput](ctx, s.pool, rawInputSQL+`where ($1::bigint = 0 or r.id < $1) order by r.id desc limit $2`, before, page.Limit(limit))
}

func (s *Store) RawInput(ctx context.Context, id int64) (RawInput, error) {
	return one[RawInput](ctx, s.pool, rawInputSQL+`where r.id = $1`, id)
}

// RawInputIDs lists the inputs of the given kinds, or of every kind, oldest
// first: the order a replay applies them in.
func (s *Store) RawInputIDs(ctx context.Context, kinds []string) ([]int64, error) {
	return values[int64](ctx, s.pool, `select id from raw_inputs where coalesce(cardinality($1::text[]), 0) = 0 or kind = any($1) order by id`, kinds)
}
