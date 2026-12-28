package store

import (
	"context"
	"time"
)

// Dated is one archive record with a time: a message, or library activity.
type Dated struct {
	At time.Time
	// Day means the source recorded a date without a time.
	Day    bool
	Kind   string
	Source string
	Ref    string
	Title  string
}

// MessagesBetween lists messages sent in [since, until), oldest first.
func (s *Store) MessagesBetween(ctx context.Context, since, until time.Time, limit int) ([]Dated, error) {
	return collect[Dated](ctx, s.pool, `
		select m.sent_at as at, false as day, 'message' as kind, m.source, m.ref,
			coalesce(nullif(m.subject, ''), left(m.body, 120)) as title
		from messages m where m.sent_at >= $1 and m.sent_at < $2
		order by m.sent_at, m.id limit $3`, since, until, limit)
}

// ActivityBetween lists watching, listening, reading and the like that falls
// in [since, until), oldest first. An instant is compared as one; a day
// without a time falls in the window when that calendar day does. Activity
// without a date is left out.
func (s *Store) ActivityBetween(ctx context.Context, since, until time.Time, limit int) ([]Dated, error) {
	var a args
	window := occurredBetween("a", since, until, &a)
	return collect[Dated](ctx, s.pool, `
		select a.occurred_at as at, a.occurred_precision = 'day' as day, a.kind, a.source, a.id as ref, a.title
		from library_activity a where true`+window+`
		order by a.occurred_at, a.id limit `+a.next(limit), a...)
}
