package scan

import "context"

// pageSize is how many items of a phase's work one request to the catalogue
// answers.
const pageSize = 2000

func eachPage[T any](ctx context.Context, next func(context.Context, T) ([]T, error), visit func(context.Context, T) error, afterItem func(context.Context) error) error {
	var after T
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		batch, err := next(ctx, after)
		if err != nil || len(batch) == 0 {
			return err
		}
		for _, p := range batch {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := visit(ctx, p); err != nil {
				return err
			}
			after = p
			if err := afterItem(ctx); err != nil {
				return err
			}
		}
	}
}

// contents is eachPage over a phase whose work is keyed by content. The
// progress line counts contents: the disk can hold several copies of one.
func contents[T any](ctx context.Context, r *run, total int64, id func(T) int64, next func(context.Context, T) ([]T, error), read func(context.Context, T) error) error {
	seen := map[int64]bool{}
	r.total, r.done = total, 0
	r.progress(true)
	if total == 0 {
		return nil
	}
	return eachPage(ctx, next, func(ctx context.Context, item T) error {
		seen[id(item)] = true
		r.done = int64(len(seen))
		return read(ctx, item)
	}, r.afterItem)
}

func (r *run) afterItem(ctx context.Context) error {
	if err := r.sc.MaybeCommit(ctx); err != nil {
		return err
	}
	r.progress(false)
	return nil
}
