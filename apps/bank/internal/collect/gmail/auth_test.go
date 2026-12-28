package gmail

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"golang.org/x/oauth2"
)

func TestSaveTokenRestrictsExistingPermissions(t *testing.T) {
	dir := t.TempDir()
	if err := saveToken(dir, &oauth2.Token{RefreshToken: "old-refresh-token"}); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(tokenPath(dir), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := saveToken(dir, &oauth2.Token{RefreshToken: "new-refresh-token"}); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(tokenPath(dir))
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("refreshed token mode = %v, want 0600", info.Mode().Perm())
	}
	raw, err := os.ReadFile(tokenPath(dir))
	if err != nil {
		t.Fatal(err)
	}
	var token oauth2.Token
	if err := json.Unmarshal(raw, &token); err != nil {
		t.Fatal(err)
	}
	if token.RefreshToken != "new-refresh-token" {
		t.Fatal("replacement did not save the refreshed token")
	}
}

func TestLoadOAuthConfigReadsGoogleAndHandEditedFiles(t *testing.T) {
	for name, raw := range map[string]string{
		"google download": `{"installed":{"client_id":"id","client_secret":"secret","auth_uri":"https://accounts.google.com/o/oauth2/auth","redirect_uris":["http://localhost"]}}`,
		"hand-edited":     `{"installed":{"ClientID":"id","ClientSecret":"secret"}}`,
		"web client":      `{"web":{"client_id":"id","client_secret":"secret"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.MkdirAll(filepath.Dir(secretPath(dir)), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(secretPath(dir), []byte(raw), 0o600); err != nil {
				t.Fatal(err)
			}
			cfg, err := loadOAuthConfig(dir)
			if err != nil {
				t.Fatal(err)
			}
			if cfg.ClientID != "id" || cfg.ClientSecret != "secret" || cfg.Endpoint.TokenURL == "" {
				t.Fatalf("incomplete OAuth config: %+v", cfg)
			}
		})
	}
}
