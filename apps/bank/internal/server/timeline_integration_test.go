package server

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/client"
	"github.com/aquitano/aqt/apps/bank/internal/httpapi"
	"github.com/aquitano/aqt/apps/bank/internal/store"
	"github.com/aquitano/aqt/apps/bank/internal/storetest"
)

func TestTimelineMergesMessagesActivityAndFiles(t *testing.T) {
	ctx := t.Context()
	dsn, _, _ := served(t)
	s := New(storetest.Open(t, dsn), nil, t.TempDir(), nil)
	host := httptest.NewServer(s.LocalHandler())
	t.Cleanup(host.Close)
	c := client.New(host.URL, "")
	activity := importWatch(t, s) // watched at 2026-08-14T09:12:33Z
	sent := time.Date(2026, 8, 14, 8, 0, 0, 0, time.UTC)
	storetest.Insert(t, s.db,
		store.Message{Source: "whatsapp", ExternalID: "in", Sender: "alice", Body: "lunch?", SentAt: sent},
		store.Message{Source: "whatsapp", ExternalID: "out", Sender: "alice", Body: "next week", SentAt: sent.AddDate(0, 0, 7)})
	day := time.Date(2026, 8, 14, 0, 0, 0, 0, time.Local)

	storetest.Exec(t, dsn, `update entries set modified_at = $1 where id = 2`, sent.Add(30*time.Minute))
	got, err := client.Call(ctx, c, GetTimeline, TimelineInput{Since: day.Format(time.DateOnly), Until: day.AddDate(0, 0, 1).Format(time.DateOnly), PageSize: httpapi.PageSize{Limit: 50}})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Events) != 3 || got.Events[0].Title != "lunch?" || !strings.HasPrefix(got.Events[0].Ref, "msg:") || got.Events[2].Ref != activity.ID {
		t.Fatalf("events = %+v", got.Events)
	}
	if got.Events[1].Ref != "content:abababababababab" || got.Events[1].Source != "Archive" {
		t.Fatalf("the file is not between the message and the watch: %+v", got.Events)
	}
	if only, err := client.Call(ctx, c, GetTimeline, TimelineInput{Since: day.Format(time.DateOnly), Until: day.AddDate(0, 0, 1).Format(time.DateOnly), Group: []string{"activity"}, PageSize: httpapi.PageSize{Limit: 1}}); err != nil || len(only.Events) != 1 || len(only.Truncated) != 0 {
		t.Fatalf("one group with exactly limit events: %+v, %v", only, err)
	}
	if only, err := client.Call(ctx, c, GetTimeline, TimelineInput{Since: day.Format(time.DateOnly), Until: day.AddDate(0, 0, 8).Format(time.DateOnly), Group: []string{"message"}, PageSize: httpapi.PageSize{Limit: 1}}); err != nil || len(only.Events) != 1 || len(only.Truncated) != 1 {
		t.Fatalf("one group past its limit: %+v, %v", only, err)
	}
}
