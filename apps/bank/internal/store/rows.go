package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// noTime is Go's zero time, which a time.Time field holds for a null date.
const noTime = `'0001-01-01 00:00Z'::timestamptz`

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// collect reads a statement's rows into T, matching columns to fields by
// name. The result is never nil, so it encodes as [].
func collect[T any](ctx context.Context, q querier, sql string, args ...any) ([]T, error) {
	rows, _ := q.Query(ctx, sql, args...) // CollectRows returns this error.
	return pgx.CollectRows(rows, pgx.RowToStructByNameLax[T])
}

// values is collect for a statement with one column.
func values[T any](ctx context.Context, q querier, sql string, args ...any) ([]T, error) {
	rows, _ := q.Query(ctx, sql, args...)
	return pgx.CollectRows(rows, pgx.RowTo[T])
}

// one is collect for a statement with one row, and ErrNotFound without one.
func one[T any](ctx context.Context, q querier, sql string, args ...any) (T, error) {
	rows, _ := q.Query(ctx, sql, args...)
	return found(pgx.CollectOneRow(rows, pgx.RowToStructByNameLax[T]))
}

// value is one for a statement with one column.
func value[T any](ctx context.Context, q querier, sql string, args ...any) (T, error) {
	rows, _ := q.Query(ctx, sql, args...)
	return found(pgx.CollectOneRow(rows, pgx.RowTo[T]))
}

// inTx commits what fn did, or rolls it back when fn fails.
func inTx[T any](ctx context.Context, s *Store, fn func(pgx.Tx) (T, error)) (T, error) {
	var out T
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) (err error) {
		out, err = fn(tx)
		return err
	})
	if err != nil {
		var none T
		return none, err
	}
	return out, nil
}

func found[T any](v T, err error) (T, error) {
	if errors.Is(err, pgx.ErrNoRows) {
		return v, ErrNotFound
	}
	return v, err
}

// optional is nil where v was not found.
func optional[T any](v T, err error) (*T, error) {
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	return &v, err
}
