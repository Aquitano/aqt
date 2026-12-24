package store

import (
	"context"

	"github.com/aquitano/aqt/apps/bank/internal/ref"
)

type Branch struct {
	Messages   []MessageDetail `json:"messages"`
	Incomplete bool            `json:"incomplete"`
}

// MessageBranch reads only the ancestors of the selected answer, in reply order.
// The path guard stops cycles; the depth limit bounds damaged or huge exports.
func (s *Store) MessageBranch(ctx context.Context, cited ref.Message) (Branch, error) {
	messages, err := collect[MessageDetail](ctx, s.pool, `with recursive chain as (
 select id,source,thread_id,parent_external_id,1 depth,array[id] path from messages where ref=$1
 union all
 select m.id,m.source,m.thread_id,m.parent_external_id,c.depth+1,c.path||m.id
 from chain c join messages m on m.source=c.source and m.thread_id=c.thread_id and m.external_id=c.parent_external_id
 where c.depth<1000 and not m.id=any(c.path)
 ) select `+detailColumns+` from messages m join chain c on c.id=m.id order by c.depth desc`, cited.String())
	if err == nil && len(messages) == 0 {
		err = ErrNotFound
	}
	return Branch{Messages: messages, Incomplete: len(messages) > 0 && messages[0].ParentExternalID != ""}, err
}

func (s *Store) MessageParent(ctx context.Context, child ref.Message) (Message, error) {
	return one[Message](ctx, s.pool, `select `+messageColumns+` from messages m join messages child
 on m.source=child.source and m.thread_id=child.thread_id and m.external_id=child.parent_external_id
 where child.ref=$1`, child.String())
}
