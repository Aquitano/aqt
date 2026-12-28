// Package gmail syncs a Gmail mailbox via the REST API. Messages are fetched
// with format=raw so the archive keeps original RFC 822 bytes; parsing is
// shared with the other mail importers via the eml package.
//
// Setup: create an OAuth client ("Desktop app") in Google Cloud Console with
// the gmail.readonly scope and put the downloaded JSON at
// <dataDir>/gmail/client_secret.json, then run `bank auth gmail`.
package gmail

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"

	"github.com/aquitano/aqt/apps/bank/internal/atomicfile"
)

const scope = "https://www.googleapis.com/auth/gmail.readonly"

func secretPath(dataDir string) string { return filepath.Join(dataDir, "gmail", "client_secret.json") }
func tokenPath(dataDir string) string  { return filepath.Join(dataDir, "gmail", "token.json") }

// Authorized reports whether `bank auth gmail` stored a token under dataDir.
func Authorized(dataDir string) bool {
	_, err := os.Stat(tokenPath(dataDir))
	return err == nil
}

func loadOAuthConfig(dataDir string) (*oauth2.Config, error) {
	raw, err := os.ReadFile(secretPath(dataDir))
	if err != nil {
		return nil, fmt.Errorf("no OAuth client credentials: %w\n(create a Desktop-app OAuth client in Google Cloud Console and save its JSON there)", err)
	}
	// Google's download says client_id and client_secret. Earlier versions could
	// only read files edited by hand to say ClientID and ClientSecret, so those
	// still load.
	type client struct {
		ID           string `json:"client_id"`
		Secret       string `json:"client_secret"`
		LegacyID     string `json:"ClientID"`
		LegacySecret string `json:"ClientSecret"`
	}
	var f struct{ Installed, Web client }
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("%s: %w", secretPath(dataDir), err)
	}
	c := f.Installed
	if c == (client{}) {
		c = f.Web
	}
	cfg := &oauth2.Config{
		ClientID:     cmp.Or(c.LegacyID, c.ID),
		ClientSecret: cmp.Or(c.LegacySecret, c.Secret),
		Endpoint:     google.Endpoint,
		Scopes:       []string{scope},
	}
	if cfg.ClientID == "" {
		return nil, fmt.Errorf("%s: expected an \"installed\" OAuth client", secretPath(dataDir))
	}
	return cfg, nil
}

// Authorize runs the loopback OAuth flow and saves the refresh token.
// port 0 picks a random port; pass a fixed one when tunnelling via
// `ssh -L port:127.0.0.1:port` to authorize a headless box from a laptop.
//
// bind is the address the callback listener accepts on, and defaults to
// loopback. Inside a container loopback is the container's own, which no
// published port can reach, so that one case passes 0.0.0.0 — while the
// redirect URL stays 127.0.0.1, both because Google only registers loopback
// redirects for a Desktop client and because the browser resolves it on the
// machine holding the tunnel.
func Authorize(ctx context.Context, dataDir, bind string, port int) error {
	cfg, err := loadOAuthConfig(dataDir)
	if err != nil {
		return err
	}
	if bind == "" {
		bind = "127.0.0.1"
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(bind, strconv.Itoa(port)))
	if err != nil {
		return err
	}
	defer ln.Close()
	_, boundPort, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		return err
	}
	cfg.RedirectURL = "http://127.0.0.1:" + boundPort + "/"

	state := rand.Text()
	verifier := oauth2.GenerateVerifier()

	url := cfg.AuthCodeURL(state, oauth2.AccessTypeOffline,
		oauth2.S256ChallengeOption(verifier), oauth2.SetAuthURLParam("prompt", "consent"))
	fmt.Printf("Open this URL in a browser that can reach %s:\n\n  %s\n\nWaiting for Google to redirect back...\n",
		cfg.RedirectURL, url)

	type outcome struct {
		code string
		err  error
	}
	ch := make(chan outcome, 1)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("state") != state {
			http.Error(w, "state mismatch", http.StatusBadRequest)
			ch <- outcome{err: fmt.Errorf("oauth state mismatch (stale or forged callback) — run bank auth gmail again")}
			return
		}
		if e := q.Get("error"); e != "" {
			fmt.Fprintln(w, "Authorization failed; you can close this tab.")
			ch <- outcome{err: fmt.Errorf("authorization denied: %s", e)}
			return
		}
		fmt.Fprintln(w, "Authorized. You can close this tab and return to the terminal.")
		ch <- outcome{code: q.Get("code")}
	})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	var o outcome
	select {
	case o = <-ch:
	case <-time.After(10 * time.Minute):
		return fmt.Errorf("timed out waiting for the OAuth redirect")
	case <-ctx.Done():
		return ctx.Err()
	}
	if o.err != nil {
		return o.err
	}
	tok, err := cfg.Exchange(ctx, o.code, oauth2.VerifierOption(verifier))
	if err != nil {
		return err
	}
	if err := saveToken(dataDir, tok); err != nil {
		return err
	}
	fmt.Println("Token saved to", tokenPath(dataDir))
	return nil
}

// saveToken writes atomically: a crash mid-write must not destroy the only
// copy of the refresh token.
func saveToken(dataDir string, tok *oauth2.Token) error {
	raw, err := json.Marshal(tok)
	if err != nil {
		return err
	}
	dir := filepath.Dir(tokenPath(dataDir))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return atomicfile.Write(tokenPath(dataDir), bytes.NewReader(raw))
}

// persistingSource re-saves the token whenever Google rotates it. The client's
// ReuseTokenSource serializes the calls.
type persistingSource struct {
	dataDir string
	src     oauth2.TokenSource
	last    string
}

func (p *persistingSource) Token() (*oauth2.Token, error) {
	tok, err := p.src.Token()
	if err != nil {
		return nil, err
	}
	if tok.AccessToken != p.last {
		if err := saveToken(p.dataDir, tok); err != nil {
			return nil, err
		}
		p.last = tok.AccessToken
	}
	return tok, nil
}

func httpClient(ctx context.Context, dataDir string) (*http.Client, error) {
	cfg, err := loadOAuthConfig(dataDir)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(tokenPath(dataDir))
	if err != nil {
		return nil, fmt.Errorf("not authorized yet — run `bank auth gmail` first (%w)", err)
	}
	var tok oauth2.Token
	if err := json.Unmarshal(raw, &tok); err != nil {
		return nil, err
	}
	src := &persistingSource{dataDir: dataDir, src: cfg.TokenSource(ctx, &tok), last: tok.AccessToken}
	return oauth2.NewClient(ctx, src), nil
}
