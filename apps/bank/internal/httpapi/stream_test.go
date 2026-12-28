package httpapi

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/adapters/humago"
)

type uploadInput struct{ Stream }

// A client that stops sending gets its answer instead of holding the
// connection, and work that follows a whole body is not cut short.
func TestUploadThatStallsIsRefused(t *testing.T) {
	previous := stallTimeout
	stallTimeout = 200 * time.Millisecond
	t.Cleanup(func() { stallTimeout = previous })

	mux := http.NewServeMux()
	api := humago.New(mux, Config("test", "", "mint"))
	Register(api, Op[uploadInput, string]{Operation{ID: "upload", Method: http.MethodPost, Path: "/upload"}},
		func(ctx context.Context, in *uploadInput) (string, error) {
			in.Open(1 << 10)
			if _, err := io.Copy(io.Discard, in); err != nil {
				return "", in.Failed()
			}
			select {
			case <-ctx.Done():
				return "", Internal.New("the request was cancelled")
			case <-time.After(2 * stallTimeout):
				return "stored", nil
			}
		})
	server := httptest.NewServer(mux)
	defer server.Close()

	for body, want := range map[string]string{"half": "422 the body did not arrive in time", "whole body": "200 stored"} {
		conn, err := net.Dial("tcp", server.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if err := conn.SetDeadline(time.Now().Add(10 * time.Second)); err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(conn, "POST /upload HTTP/1.1\r\nHost: test\r\nContent-Length: %d\r\n\r\n%s", len("whole body"), body)
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("%q: %v", body, err)
		}
		answer, _ := io.ReadAll(resp.Body)
		status, message, _ := strings.Cut(want, " ")
		if fmt.Sprint(resp.StatusCode) != status || !strings.Contains(string(answer), message) {
			t.Errorf("%q: %d %s, want %s", body, resp.StatusCode, answer, want)
		}
	}
}
