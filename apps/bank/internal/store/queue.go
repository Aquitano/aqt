package store

import (
	"context"
	"time"
)

// QueueStat is one job queue's backlog.
type QueueStat struct {
	Queue string `json:"queue"`
	// Waiting counts jobs available now, scheduled, or waiting to retry.
	Waiting int64 `json:"waiting"`
	Running int64 `json:"running"`
	// Failed counts jobs that used every attempt, kept for seven days.
	Failed int64 `json:"failed"`
	// OldestWaiting is when the longest-waiting available job became due. A
	// queue nobody works shows here first.
	OldestWaiting *time.Time `json:"oldest_waiting,omitempty"`
}

// QueueStats reads River's job table per queue, leaving out completed and
// cancelled jobs.
func (s *Store) QueueStats(ctx context.Context) ([]QueueStat, error) {
	return collect[QueueStat](ctx, s.pool, `
		select queue,
		       count(*) filter (where state in ('available', 'scheduled', 'retryable')) as waiting,
		       count(*) filter (where state = 'running') as running,
		       count(*) filter (where state = 'discarded') as failed,
		       min(scheduled_at) filter (where state = 'available') as oldest_waiting
		from river_job
		where state in ('available', 'scheduled', 'retryable', 'running', 'discarded')
		group by queue order by queue`)
}
