package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/library"
	"github.com/jackc/pgx/v5"
)

func (s *Store) SetLibraryState(ctx context.Context, id string, edit library.StateEdit) (library.State, error) {
	if err := edit.Validate(); err != nil {
		return library.State{}, err
	}
	return inTx(ctx, s, func(tx pgx.Tx) (library.State, error) {
		var state library.State
		if _, err := value[string](ctx, tx, `select id from library_items where id=$1 for update`, id); err != nil {
			return state, err
		}
		revision, err := value[int64](ctx, tx, `select revision from library_state where item_id=$1`, id)
		if err != nil && !errors.Is(err, ErrNotFound) {
			return state, err
		}
		if revision != edit.ExpectedRevision {
			return state, library.ErrConflict
		}
		state = library.State{Revision: revision + 1, Status: edit.Status, Favorite: edit.Favorite, Progress: edit.Progress, ProgressUnit: edit.ProgressUnit, Rating: edit.Rating, Notes: edit.Notes, Tags: nonNil(edit.Tags)}
		var batch pgx.Batch
		batch.Queue(`insert into library_state(item_id,revision,status,favorite,progress,progress_unit,rating,notes,tags) values($1,$2,$3,$4,$5,$6,$7,$8,$9)
  on conflict(item_id) do update set revision=excluded.revision,status=excluded.status,favorite=excluded.favorite,progress=excluded.progress,progress_unit=excluded.progress_unit,rating=excluded.rating,notes=excluded.notes,tags=excluded.tags`, id, state.Revision, state.Status, state.Favorite, state.Progress, state.ProgressUnit, state.Rating, state.Notes, state.Tags)
		batch.Queue(`insert into library_state_edits(item_id,revision,state) values($1,$2,$3)`, id, state.Revision, state)
		batch.Queue(`update library_items set state_notes=$2,state_tags=$3 where id=$1`, id, state.Notes, state.Tags)
		return state, tx.SendBatch(ctx, &batch).Close()
	})
}

func (s *Store) LibraryStateHistory(ctx context.Context, id string) ([]library.State, error) {
	return libraryHistory[library.State](ctx, s, "library_items", id, `select state from library_state_edits where item_id=$1 order by revision desc`)
}

func (s *Store) CreateLibraryCollection(ctx context.Context, value library.Collection) (library.Collection, error) {
	check := value
	check.Personal = false
	check.Snapshot = nil
	if err := (library.ImportBatch{Version: 1, Collections: []library.Collection{check}}).Validate(); err != nil {
		return library.Collection{}, err
	}
	entries := []library.Entry{}
	if value.Snapshot != nil {
		entries = value.Snapshot.Entries
	}
	edit := library.CollectionEdit{Title: value.Title, Description: value.Description, Entries: entries}
	if err := edit.Validate(); err != nil {
		return library.Collection{}, err
	}
	id, err := libraryID("collection", value.Identity, value.ID)
	if err != nil {
		return library.Collection{}, err
	}
	return inTx(ctx, s, func(tx pgx.Tx) (library.Collection, error) {
		tag, err := tx.Exec(ctx, `insert into library_collections(id,source,account,external_id,kind,title,description,personal,revision) values($1,$2,$3,$4,$5,$6,$7,true,1) on conflict do nothing`, id, value.Source, value.Account, value.ExternalID, value.Kind, value.Title, value.Description)
		if err != nil {
			return value, err
		}
		if tag.RowsAffected() == 0 {
			return value, library.ErrConflict
		}
		value.ID, value.Personal, value.Revision = id, true, 1
		value.Snapshot, err = writeLibraryCollectionEdit(ctx, tx, id, 1, edit)
		return value, err
	})
}

func (s *Store) EditLibraryCollection(ctx context.Context, id string, edit library.CollectionEdit) (library.Collection, error) {
	if err := edit.Validate(); err != nil {
		return library.Collection{}, err
	}
	return inTx(ctx, s, func(tx pgx.Tx) (library.Collection, error) {
		collection, err := value[library.Collection](ctx, tx, `select to_jsonb(r)-'seq' from library_collections r where id=$1 for update`, id)
		switch {
		case err != nil:
			return collection, err
		case !collection.Personal:
			return collection, library.ErrReadOnly
		case collection.Revision != edit.ExpectedRevision:
			return collection, library.ErrConflict
		}
		collection.Revision++
		collection.Title, collection.Description = edit.Title, edit.Description
		if _, err = tx.Exec(ctx, `update library_collections set revision=$2,title=$3,description=$4 where id=$1`, id, collection.Revision, collection.Title, collection.Description); err != nil {
			return collection, err
		}
		collection.Snapshot, err = writeLibraryCollectionEdit(ctx, tx, id, collection.Revision, edit)
		return collection, err
	})
}

func writeLibraryCollectionEdit(ctx context.Context, tx pgx.Tx, id string, revision int64, edit library.CollectionEdit) (*library.Snapshot, error) {
	snapshot := library.Snapshot{ExternalID: fmt.Sprintf("revision:%d", revision), Captured: libraryDate(library.Date{Precision: "instant", Value: time.Now().UTC().Format(time.RFC3339Nano)}), Completeness: "complete", Entries: nonNil(edit.Entries)}
	for i := range snapshot.Entries {
		snapshot.Entries[i].Added = libraryDate(snapshot.Entries[i].Added)
	}
	var err error
	if snapshot.ID, err = insertLibrarySnapshot(ctx, tx, id, snapshot); err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `insert into library_collection_edits(collection_id,revision,title,description,snapshot_id) values($1,$2,$3,$4,$5)`, id, revision, edit.Title, edit.Description, snapshot.ID)
	return &snapshot, err
}
