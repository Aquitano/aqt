package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/blob"
	"github.com/aquitano/aqt/apps/bank/internal/fail"
	"github.com/aquitano/aqt/apps/bank/internal/httpapi"
	"github.com/aquitano/aqt/apps/bank/internal/ref"
	"github.com/aquitano/aqt/apps/bank/internal/sources"
	"github.com/aquitano/aqt/apps/bank/internal/store"
	"github.com/aquitano/aqt/apps/bank/internal/tokens"
)

// testServer has no database, for requests that are refused before one is read.
func testServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	token, err := Tokens(dir).New("test", tokens.Write)
	if err != nil {
		t.Fatal(err)
	}
	blobs, err := blob.New(filepath.Join(dir, "blobs"))
	if err != nil {
		t.Fatal(err)
	}
	return &Server{blobs: blobs, kinds: sources.All, dataDir: dir}, token
}

// send makes one request with a token and returns status plus body.
func send(t *testing.T, h http.Handler, token, method, path, body string) (int, string) {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w.Code, w.Body.String()
}

// What each route answers for a record that is there, one that is not, and a
// request that names none.
func TestRoutesAnswerWithTheDocumentedStatus(t *testing.T) {
	s, st := attachmentServer(t)
	token, err := Tokens(s.dataDir).New("test", tokens.Write)
	if err != nil {
		t.Fatal(err)
	}
	for i, m := range []store.Message{{Source: "whatsapp", ExternalID: "1", ThreadID: "t1", Body: "hi"},
		{Source: "whatsapp", ExternalID: "later", ThreadID: "t1", Body: "bye"},
		{Source: "discord", ExternalID: "2", ThreadID: "shared"}, {Source: "whatsapp", ExternalID: "3", ThreadID: "shared"}} {
		m.SentAt = time.Unix(int64(i), 0)
		if _, err := st.InsertMessage(t.Context(), m); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.CreateContact(t.Context(), "bjoern", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AddAlias(t.Context(), "bjoern", "", "bjoern@example.com"); err != nil {
		t.Fatal(err)
	}
	cited, later := ref.ForMessage("whatsapp", "", "1").String(), ref.ForMessage("whatsapp", "", "later").String()
	const ok, missing, invalid = http.StatusOK, http.StatusNotFound, http.StatusUnprocessableEntity
	h := s.Handler()
	for _, tc := range []struct {
		path, body string
		status     int
		// has must all be in the answer.
		has []string
	}{
		{"/v1/messages/" + cited, "", ok, []string{`"ref":"` + cited + `"`}},
		{"/v1/messages/msg:0123456789abcdef", "", missing, nil},
		// Only a message ref names a message.
		{"/v1/messages/7", "", invalid, nil},
		{"/v1/messages/0123456789abcdef", "", invalid, nil},
		{"/v1/messages/content:0123456789abcdef", "", invalid, nil},
		{"/v1/messages/item:0123456789abcdef0123456789abcdef", "", invalid, nil},

		{"/v1/threads/t1", "", ok, []string{`"thread_id":"t1"`, cited}},
		{"/v1/threads/t1?limit=1&around=" + later, "", ok, []string{`"ref":"` + later + `"`, `"has_before":true`}},
		{"/v1/threads/nope", "", missing, nil},
		{"/v1/threads/shared", "", invalid, []string{"discord", "whatsapp"}},

		{"/v1/search?q=hi", "", ok, []string{cited}},
		{"/v1/search?q=hi&limit=500&offset=10000&match=any", "", ok, nil},
		{"/v1/search?q=hi&offset=10001", "", invalid, nil},
		{"/v1/search?q=hi&limit=0", "", invalid, nil},
		{"/v1/search?q=hi&limit=100000", "", invalid, nil},
		{"/v1/search?q=hi&match=phrase", "", invalid, nil},
		{"/v1/search?q=%21%21%21", "", invalid, nil},
		{"/v1/search?q=hi&since=yesterday", "", invalid, nil},
		{"/v1/search?q=hi&person=nobody", "", invalid, []string{"nobody"}},
		// The contact sent none of the matches.
		{"/v1/search?q=hi&person=bjoern", "", ok, []string{`"hits":[]`}},

		{"/v1/contacts", "", ok, []string{`"name":"bjoern"`}},
		{"/v1/contacts/bjoern", "", ok, []string{"bjoern@example.com", `"sources":[]`}},
		{"/v1/contacts/nobody", "", missing, nil},
		{"/v1/contacts/nobody/messages", "", missing, nil},
		// Not a contact called suggest.
		{"/v1/contacts/suggest", "", ok, []string{"alice@example.com"}},
		{"/v1/mailboxes?source=whatsapp", "", ok, []string{"[]"}},

		{"/v1/query", `{"limit": 5}`, invalid, nil},
		{"/v1/query", `{"sql": "select 3 as n", "limit": 5}`, ok, []string{`"columns":["n"]`, `"rows":[[3]]`}},
		{"/v1/query", `{"sql": "select * from nope"}`, invalid, []string{"nope"}},
	} {
		method := http.MethodGet
		if tc.body != "" {
			method = http.MethodPost
		}
		status, body := send(t, h, token, method, tc.path, tc.body)
		if status != tc.status {
			t.Errorf("%s %s: status %d, want %d (%s)", tc.path, tc.body, status, tc.status, body)
		}
		for _, want := range tc.has {
			if !strings.Contains(body, want) {
				t.Errorf("%s %s: %s lacks %s", tc.path, tc.body, body, want)
			}
		}
		if strings.Contains(body, `"id":`) && strings.HasPrefix(tc.path, "/v1/messages/") {
			t.Errorf("%s shows a row number: %s", tc.path, body)
		}
	}
}

func TestBlobHandlerValidatesDigest(t *testing.T) {
	s, token := testServer(t)
	digest, _, err := s.blobs.Put(t.Context(), strings.NewReader("payload"))
	if err != nil {
		t.Fatal(err)
	}
	sum := digest.String()
	for _, tc := range []struct {
		name, path string
		want       int
	}{
		// Escaped so the path stays one segment and reaches the handler intact.
		{"traversal", "%2e%2e%2f%2e%2e%2fetc%2fpasswd", http.StatusUnprocessableEntity},
		{"uppercase", strings.ToUpper(sum), http.StatusUnprocessableEntity},
		{"too short", "abc123", http.StatusUnprocessableEntity},
		{"absent", sum[:63] + "f", http.StatusNotFound},
		{"present", sum, http.StatusOK},
	} {
		status, body := send(t, s.Handler(), token, http.MethodGet, "/v1/blobs/"+tc.path, "")
		if status != tc.want || (status == http.StatusOK && body != "payload") {
			t.Errorf("%s: status %d, want %d (%s)", tc.name, status, tc.want, body)
		}
	}
}

// importForm is a multipart import body: the options field, then the file.
func importForm(t *testing.T, options, name, body string) (*bytes.Buffer, string) {
	t.Helper()
	var buf bytes.Buffer
	form := multipart.NewWriter(&buf)
	if err := form.WriteField("options", options); err != nil {
		t.Fatal(err)
	}
	part, err := form.CreateFormFile("file", name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(part, body); err != nil {
		t.Fatal(err)
	}
	if err := form.Close(); err != nil {
		t.Fatal(err)
	}
	return &buf, form.FormDataContentType()
}

// A source names rows, never a path: the options are refused before any
// byte is stored, and stored bytes go to the content-addressed blob store.
func TestImportRejectsUnsafeSource(t *testing.T) {
	s, token := testServer(t)
	body, contentType := importForm(t, `{"source": "../../escape"}`, "../../escape.json", "[]")
	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/v1/import/json", body)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", contentType)
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status %d, want 422", w.Code)
	}
	err := filepath.WalkDir(filepath.Dir(s.dataDir), func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		stored := !d.IsDir() && strings.HasPrefix(path, filepath.Join(s.dataDir, "blobs"))
		if stored || strings.Contains(d.Name(), "escape") {
			t.Errorf("a refused import wrote %s", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestImportFailureSeparatesInputFromInfrastructure(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want int
	}{
		{errors.New("no chat .txt inside zip"), http.StatusUnprocessableEntity},
		{fail.Opf("insert message: %w", errors.New("connection refused")), http.StatusInternalServerError},
		{fmt.Errorf("wrapped: %w", fail.Op(errors.New("disk full"))), http.StatusInternalServerError},
		{context.Canceled, http.StatusInternalServerError},
	} {
		var failed *httpapi.Error
		if !errors.As(importFailure(tc.err), &failed) || failed.GetStatus() != tc.want {
			t.Errorf("%v: %v, want status %d", tc.err, failed, tc.want)
		}
	}
}

func TestTokensAreCheckedAndOnlyWriteTokensWrite(t *testing.T) {
	s, _ := attachmentServer(t)
	writer, err := Tokens(s.dataDir).New("writer", tokens.Write)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := Tokens(s.dataDir).New("reader", tokens.Read)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, token, method, path, body string
		want                            int
	}{
		{"no token", "", http.MethodGet, "/v1/search?q=hi", "", http.StatusUnauthorized},
		{"a wrong token", writer + "nope", http.MethodGet, "/v1/search?q=hi", "", http.StatusUnauthorized},
		{"a read token reads", reader, http.MethodGet, "/v1/search?q=hi", "", http.StatusOK},
		{"a read token runs read-only SQL", reader, http.MethodPost, "/v1/query", `{"sql": "select 1"}`, http.StatusOK},
		{"a read token looks items up by POST", reader, http.MethodPost, "/v1/library/items/summaries", `{"ids": ["item:x"]}`, http.StatusOK},
		{"a read token cannot write", reader, http.MethodDelete, "/v1/attachments/" + strings.Repeat("ab", 32) + "/text", "", http.StatusForbidden},
		{"a read token cannot import", reader, http.MethodPost, "/v1/import/json", "[]", http.StatusForbidden},
		{"a read token cannot record a note", reader, http.MethodPut, "/v1/sources/gmail/note", `{"text": "x"}`, http.StatusForbidden},
		{"a write token may write", writer, http.MethodPut, "/v1/sources/gmail/note", `{"text": "x"}`, http.StatusOK},
	} {
		if status, body := send(t, s.Handler(), tc.token, tc.method, tc.path, tc.body); status != tc.want {
			t.Errorf("%s: status %d, want %d (%s)", tc.name, status, tc.want, body)
		}
	}
}

func TestUnreadableTokenFileIsTheServersFault(t *testing.T) {
	s, token := testServer(t)
	if err := os.Remove(Tokens(s.dataDir).Path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(Tokens(s.dataDir).Path, 0o700); err != nil {
		t.Fatal(err)
	}
	if status, body := send(t, s.Handler(), token, http.MethodGet, "/v1/stats", ""); status != http.StatusInternalServerError || !strings.Contains(body, `"Internal"`) {
		t.Fatalf("status %d, want 500 (%s)", status, body)
	}
}
