package media

import (
	"bytes"
	"cmp"
	"context"
	"encoding/csv"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/fieldhash"
	"github.com/aquitano/aqt/apps/bank/internal/ingest"
	"github.com/aquitano/aqt/apps/bank/internal/library"
)

var netflixSeason = regexp.MustCompile(`(?i):\s*(?:season|staffel|series|book|part)\s+(\d+)\s*:`)

// Netflix reads a "Viewing activity" CSV. Netflix exports have no native
// viewing ids, so a viewing is identified by its title, its date and its
// occurrence count for that pair within the export.
type Netflix struct{}

type NetflixOptions struct {
	Source    string `json:"source,omitempty" help:"Source name to file the records under (default netflix)."`
	Account   string `json:"account,omitempty" help:"Profile or account identity; keep it stable across imports."`
	DateOrder string `json:"date_order,omitempty" help:"Order of slash dates: mdy (default) or dmy."`
}

func (o *NetflixOptions) Normalize() error {
	o.Source = cmp.Or(o.Source, "netflix")
	o.DateOrder = cmp.Or(o.DateOrder, "mdy")
	if o.DateOrder != "mdy" && o.DateOrder != "dmy" {
		return fmt.Errorf("Netflix date order must be mdy or dmy")
	}
	return ingest.ValidSource(o.Source)
}

func (Netflix) Kind() string { return "netflix" }

func (Netflix) Parse(_ context.Context, raw ingest.Raw, opts NetflixOptions, out ingest.Emitter) error {
	data, err := os.ReadFile(raw.Path)
	if err != nil {
		return err
	}
	columns, rows, err := ingest.ReadTable(csv.NewReader(bytes.NewReader(bytes.TrimPrefix(data, []byte("\ufeff")))))
	if err != nil {
		return fmt.Errorf("Netflix header: %w", err)
	}
	if !columns.Has("title") || !columns.Has("date") {
		return fmt.Errorf("Netflix CSV requires Title and Date columns")
	}
	batch := library.ImportBatch{Version: 1}
	items := map[string]bool{}
	occurrences := map[string]int{}
	row := 1
	for values, err := range rows {
		row++
		if err != nil {
			return fmt.Errorf("Netflix CSV row %d: %w", row, err)
		}
		title := columns.Get(values, "title")
		date, err := netflixDate(columns.Get(values, "date"), opts.DateOrder)
		if title == "" || err != nil {
			out.Issue(ingest.Issuef(ingest.Skipped, "%s: CSV row %d has an empty title or invalid date", raw.Name, row))
			continue
		}
		at := provenance(raw.Name, "CSV row %d", row)
		itemIdentity := library.Identity{Source: opts.Source, Account: opts.Account, ExternalID: "title:" + fieldhash.Hex(title)}
		itemID := library.StableID("item", itemIdentity)
		if !items[itemID] {
			item := library.Item{Identity: itemIdentity, ID: itemID, Kind: "other", Title: title, Provenance: at}
			if match := netflixSeason.FindStringSubmatchIndex(title); match != nil {
				n, _ := strconv.Atoi(title[match[2]:match[3]])
				item.Kind = "episode"
				item.Series = strings.TrimSpace(title[:match[0]])
				item.Season = &n
			}
			batch.Items = append(batch.Items, item)
			items[itemID] = true
		}
		viewing := fieldhash.Hex(title, date.Precision, date.Value)
		occurrences[viewing]++
		event := library.Identity{Source: opts.Source, Account: opts.Account, ExternalID: fmt.Sprintf("viewing:%s:occurrence:%d", viewing, occurrences[viewing])}
		batch.Activity = append(batch.Activity, library.Activity{Identity: event, ID: library.StableID("activity", event), ItemID: itemID, Kind: "watch", Title: title, Occurred: date, Provenance: at})
	}
	if len(batch.Activity) == 0 {
		return fmt.Errorf("Netflix CSV contained no usable viewing records")
	}
	return out.Library(batch)
}

func netflixDate(value, order string) (library.Date, error) {
	if order == "dmy" && strings.Contains(value, "/") {
		return parseDay(value, "2/1/06", "2/1/2006")
	}
	return exportDate(value)
}

func exportDate(value string) (library.Date, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return library.Date{Precision: "unknown"}, nil
	}
	if t, err := time.Parse(time.RFC3339, value); err == nil {
		return library.Date{Value: t.Format(time.RFC3339Nano), Precision: "instant"}, nil
	}
	return parseDay(value, "2006-01-02", "1/2/06", "1/2/2006", "02.01.2006")
}

func parseDay(value string, layouts ...string) (library.Date, error) {
	t := ingest.ParseTime(value, layouts...)
	if t.IsZero() {
		return library.Date{}, fmt.Errorf("unrecognized date %q", value)
	}
	return library.Date{Value: t.Format("2006-01-02"), Precision: "day"}, nil
}
