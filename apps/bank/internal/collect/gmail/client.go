package gmail

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// apiBase is a var so tests can point the client at an httptest server; the
// sync logic is where the interesting failure modes live and it is not worth
// mocking at a coarser grain.
var apiBase = "https://gmail.googleapis.com/gmail/v1/users/me"

// retryBase is the unit of the exponential backoff between retries; tests
// shrink it so a deliberately failing endpoint does not cost 14 seconds.
var retryBase = time.Second

type client struct {
	http *http.Client
}

func newClient(ctx context.Context, dataDir string) (*client, error) {
	hc, err := httpClient(ctx, dataDir)
	if err != nil {
		return nil, err
	}
	return &client{http: hc}, nil
}

// errNotFound distinguishes an expired startHistoryId (404) from real failures.
var errNotFound = fmt.Errorf("not found")

func (c *client) getJSON(ctx context.Context, path string, out any) error {
	var lastErr error
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			select {
			case <-time.After(time.Duration(1<<attempt) * retryBase):
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, apiBase+path, nil)
		if err != nil {
			return err
		}
		resp, err := c.http.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		switch {
		case resp.StatusCode == http.StatusOK && err == nil:
			return json.Unmarshal(body, out)
		case resp.StatusCode == http.StatusNotFound:
			return errNotFound
		case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
			lastErr = fmt.Errorf("gmail api %d: %s", resp.StatusCode, firstLine(body))
			continue
		default:
			return fmt.Errorf("gmail api %d: %s", resp.StatusCode, firstLine(body))
		}
	}
	return lastErr
}

func firstLine(b []byte) string {
	s := strings.TrimSpace(string(b))
	if i := strings.IndexByte(s, '\n'); i > 0 {
		s = s[:i]
	}
	if len(s) > 200 {
		s = s[:200]
	}
	return s
}

type profile struct {
	EmailAddress string `json:"emailAddress"`
	HistoryID    string `json:"historyId"`
}

func (c *client) profile(ctx context.Context) (profile, error) {
	var p profile
	err := c.getJSON(ctx, "/profile", &p)
	return p, err
}

// getPages reads every page of a list, whose path already has a query.
func getPages[P interface{ next() string }](ctx context.Context, c *client, path string, each func(P)) error {
	for next := path; ; {
		var page P
		if err := c.getJSON(ctx, next, &page); err != nil {
			return err
		}
		each(page)
		if page.next() == "" {
			return nil
		}
		next = path + "&pageToken=" + url.QueryEscape(page.next())
	}
}

type pageToken struct {
	NextPageToken string `json:"nextPageToken"`
}

func (p pageToken) next() string { return p.NextPageToken }

type messageID struct {
	ID string `json:"id"`
}

// listMessageIDs walks the full mailbox, newest first.
func (c *client) listMessageIDs(ctx context.Context) ([]string, error) {
	type page struct {
		pageToken
		Messages []messageID `json:"messages"`
	}
	var ids []string
	err := getPages(ctx, c, "/messages?maxResults=500", func(p page) {
		for _, m := range p.Messages {
			ids = append(ids, m.ID)
		}
	})
	return ids, err
}

type rawMessage struct {
	ID           string
	ThreadID     string
	Raw          []byte
	InternalDate time.Time
}

func (c *client) getRaw(ctx context.Context, id string) (rawMessage, error) {
	var resp struct {
		ID           string `json:"id"`
		ThreadID     string `json:"threadId"`
		InternalDate string `json:"internalDate"`
		Raw          string `json:"raw"`
	}
	if err := c.getJSON(ctx, "/messages/"+id+"?format=raw", &resp); err != nil {
		return rawMessage{}, err
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(resp.Raw, "="))
	if err != nil {
		return rawMessage{}, fmt.Errorf("message %s: %w", id, err)
	}
	out := rawMessage{ID: resp.ID, ThreadID: resp.ThreadID, Raw: raw}
	if ms, err := strconv.ParseInt(resp.InternalDate, 10, 64); err == nil {
		out.InternalDate = time.UnixMilli(ms)
	}
	return out, nil
}

// listHistory returns message ids added since startHistoryID and the new
// history id. errNotFound means the start id has expired and the caller must
// fall back to a full listing.
func (c *client) listHistory(ctx context.Context, startHistoryID string) ([]string, string, error) {
	type page struct {
		pageToken
		HistoryID string `json:"historyId"`
		History   []struct {
			MessagesAdded []struct {
				Message messageID `json:"message"`
			} `json:"messagesAdded"`
		} `json:"history"`
	}
	seen := map[string]bool{"": true}
	var ids []string
	historyID := ""
	path := "/history?historyTypes=messageAdded&maxResults=500&startHistoryId=" + url.QueryEscape(startHistoryID)
	err := getPages(ctx, c, path, func(p page) {
		historyID = cmp.Or(p.HistoryID, historyID)
		for _, h := range p.History {
			for _, added := range h.MessagesAdded {
				if id := added.Message.ID; !seen[id] {
					seen[id] = true
					ids = append(ids, id)
				}
			}
		}
	})
	return ids, historyID, err
}
