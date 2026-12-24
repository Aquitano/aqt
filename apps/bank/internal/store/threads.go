package store

import (
	"cmp"
	"context"
	"slices"
	"strings"

	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/page"
	"github.com/aquitano/aqt/apps/bank/internal/ref"
)

type Thread struct {
	ThreadID  string          `json:"thread_id"`
	Source    string          `json:"source"`
	Messages  []MessageDetail `json:"messages"`
	Truncated bool            `json:"truncated" doc:"The page is not the whole conversation: has_before or has_after is set."`
	HasBefore bool            `json:"has_before" doc:"Older messages exist; pass the first message's ref as before."`
	HasAfter  bool            `json:"has_after" doc:"Newer messages exist; pass the last message's ref as after."`
}

// Cursors name messages in this thread. Pages use (sort_at, id), so messages
// with equal timestamps are neither repeated nor skipped, and undated
// messages come first.
type ThreadOpts struct {
	Limit  int
	Before ref.Message
	After  ref.Message
	Around ref.Message
	Latest bool
}

func (o ThreadOpts) Validate() error {
	positions := 0
	for _, cursor := range []ref.Message{o.Before, o.After, o.Around} {
		if !cursor.IsZero() {
			positions++
		}
	}
	if o.Latest {
		positions++
	}
	if positions > 1 {
		return fail.Invalidf("use only one of before, after, around, or latest")
	}
	return nil
}

func (s *Store) GetThread(ctx context.Context, source, threadID string, limit int) (Thread, error) {
	return s.GetThreadPage(ctx, source, threadID, ThreadOpts{Limit: limit})
}

func (s *Store) GetThreadPage(ctx context.Context, source, threadID string, o ThreadOpts) (Thread, error) {
	out := Thread{ThreadID: CleanText(threadID), Source: source, Messages: []MessageDetail{}}
	if err := o.Validate(); err != nil {
		return out, err
	}
	if out.ThreadID == "" {
		return out, fail.Invalidf("thread id must not be empty")
	}
	if source == "" {
		sources, err := values[string](ctx, s.pool, `select distinct source from messages where thread_id = $1 order by source`, out.ThreadID)
		if err != nil {
			return out, err
		}
		if len(sources) == 0 {
			return out, ErrNotFound
		}
		if len(sources) > 1 {
			return out, fail.Invalidf("thread %q exists in %d sources (%s); pass --source to pick one", threadID, len(sources), strings.Join(sources, ", "))
		}
		out.Source = sources[0]
	}
	var anchor int64
	cursor := cmp.Or(o.Before, o.After, o.Around)
	if !cursor.IsZero() {
		var err error
		if anchor, err = value[int64](ctx, s.pool, `select id from messages where ref = $1 and source = $2 and thread_id = $3`,
			cursor.String(), out.Source, out.ThreadID); err != nil {
			return out, err
		}
	}
	limit := page.Limit(o.Limit)
	var err error
	switch {
	case !o.Around.IsZero():
		var newer []MessageDetail
		if out.Messages, err = s.threadRows(ctx, out, anchor, "<", limit/2); err != nil {
			return out, err
		}
		newer, err = s.threadRows(ctx, out, anchor, ">=", limit-len(out.Messages))
		out.Messages = append(out.Messages, newer...)
	case !o.Before.IsZero():
		out.Messages, err = s.threadRows(ctx, out, anchor, "<", limit)
	case !o.After.IsZero():
		out.Messages, err = s.threadRows(ctx, out, anchor, ">", limit)
	case o.Latest:
		out.Messages, err = s.threadRows(ctx, out, 0, "<", limit)
	default:
		out.Messages, err = s.threadRows(ctx, out, 0, ">", limit)
	}
	if err != nil {
		return out, err
	}
	if len(out.Messages) == 0 {
		if cursor.IsZero() {
			return out, ErrNotFound
		}
		out.HasBefore, out.HasAfter = !o.After.IsZero(), !o.Before.IsZero()
	} else {
		first, last := out.Messages[0].ID, out.Messages[len(out.Messages)-1].ID
		err = s.pool.QueryRow(ctx, `select
			exists(select 1 from messages where source=$1 and thread_id=$2 and (sort_at,id)<((select sort_at from messages where id=$3),$3)),
			exists(select 1 from messages where source=$1 and thread_id=$2 and (sort_at,id)>((select sort_at from messages where id=$4),$4))`,
			out.Source, out.ThreadID, first, last).Scan(&out.HasBefore, &out.HasAfter)
	}
	out.Truncated = out.HasBefore || out.HasAfter
	return out, err
}

// threadRows are the messages nearest to one side of the anchor, or to that
// side of the whole thread without one, oldest first.
func (s *Store) threadRows(ctx context.Context, thread Thread, anchor int64, side string, limit int) ([]MessageDetail, error) {
	order, where := "asc", ""
	if side == "<" {
		order = "desc"
	}
	a := args{thread.Source, thread.ThreadID, limit}
	if anchor != 0 {
		id := a.next(anchor)
		where = ` and (m.sort_at,m.id) ` + side + ` ((select sort_at from messages where id=` + id + `),` + id + `)`
	}
	messages, err := collect[MessageDetail](ctx, s.pool, `select `+detailColumns+` from messages m where m.source=$1 and m.thread_id=$2`+where+`
		order by m.sort_at `+order+`, m.id `+order+` limit $3`, a...)
	if side == "<" {
		slices.Reverse(messages)
	}
	return messages, err
}
