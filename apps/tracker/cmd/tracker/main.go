// tracker is the browsing-memory service: events and HTML captures in from
// the browser extension, extracted records and attention analytics out.
package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/aquitano/aqt/apps/tracker/internal/auth"
	"github.com/aquitano/aqt/apps/tracker/internal/blob"
	"github.com/aquitano/aqt/apps/tracker/internal/client"
	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
	_ "github.com/aquitano/aqt/apps/tracker/internal/extractor/all"
	"github.com/aquitano/aqt/apps/tracker/internal/ingest"
	"github.com/aquitano/aqt/apps/tracker/internal/metrics"
	"github.com/aquitano/aqt/apps/tracker/internal/processor"
	"github.com/aquitano/aqt/apps/tracker/internal/store"
	"github.com/aquitano/aqt/apps/tracker/internal/urlnorm"
)

const usage = `tracker — browsing memory

Usage:
  tracker serve [--listen 127.0.0.1:8490] [--workers 3]   HTTP ingest plus in-process extraction workers
  tracker migrate                                         apply pending migrations and exit
  tracker reprocess [--extractor name] [--failed] [--all] re-queue extraction
                                                          (default: every capture under the current version;
                                                          --failed: retry failed jobs; --all: wipe and rebuild
                                                          records and derivations from the raw blobs)
  tracker blob <hash-or-url>                              write a stored capture's HTML to stdout: a blob hash,
                                                          or the most recent capture of a page
  tracker login                                           device-code sign in against the OIDC issuer
  tracker logout                                          forget the stored token
  tracker stats [--json]                                  table counts, blob sizes, queue and record totals
  tracker search [--extractor name] [--limit n] [--json] <query>
                                                          BM25 search over extracted records, with each
                                                          hit's visits
  tracker show [--json] <record-id>                       one record in full: title, URL, visits, search text
  tracker visits [--json] <url>                           how often and how long a page was open, captured or not
  tracker time [--since 24h] [--until when] [--by host|app|category] [--json]
                                                          active time per site, desktop app or category;
                                                          since and until take a duration back from now
                                                          (90m, 24h, 7d) or a local date (2026-10-01)
  tracker forget <url> | --host <host>                    delete everything recorded for a page, or a host and
                                                          its subdomains; backups keep it until they rotate out
  tracker healthcheck                                     exit 0 when the server's /healthz answers ok

stats, search, show, visits, time, forget and healthcheck go over HTTP, so
they work against a tracker on another machine; serve, migrate, reprocess and
blob need the database itself.

Environment:
  TRACKER_DATABASE_URL   default postgres://tracker:tracker@127.0.0.1:5435/tracker?sslmode=disable
  TRACKER_LISTEN         default 127.0.0.1:8490
  TRACKER_WORKERS        default 3
  TRACKER_LOG_LEVEL      debug | info | warn | error (default info)
  TRACKER_SERVER_URL     default http://127.0.0.1:8490, what the CLI talks to
  TRACKER_OIDC_ISSUER    unset, which means no authentication on either side
  TRACKER_OIDC_AUDIENCE  audience serve requires in a token, usually the client id
  TRACKER_OIDC_CLIENT_ID client id the CLI signs in as
  TRACKER_TOKEN_PATH     default <user config dir>/tracker/token.json
  TRACKER_EXTENSION_ID   the one extension whose origin serve accepts; unset, any
`

// version is the commit the image was built from, set by the Dockerfile.
var version = "dev"

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	name, args := os.Args[1], os.Args[2:]
	if slices.Contains([]string{"help", "--help", "-h"}, name) {
		fmt.Print(usage)
		return
	}
	run, ok := commands[name]
	if !ok {
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n%s", name, usage)
		os.Exit(2)
	}
	if err := run(context.Background(), args); err != nil {
		fmt.Fprintln(os.Stderr, "tracker:", err)
		os.Exit(1)
	}
}

var commands = map[string]func(context.Context, []string) error{
	"serve":       cmdServe,
	"migrate":     cmdMigrate,
	"reprocess":   cmdReprocess,
	"blob":        cmdBlob,
	"login":       cmdLogin,
	"logout":      cmdLogout,
	"stats":       cmdStats,
	"search":      cmdSearch,
	"show":        cmdShow,
	"visits":      cmdVisits,
	"time":        cmdTime,
	"forget":      cmdForget,
	"healthcheck": cmdHealthcheck,
}

func env(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func databaseURL() string {
	return env("TRACKER_DATABASE_URL", "postgres://tracker:tracker@127.0.0.1:5435/tracker?sslmode=disable")
}

func logger() *slog.Logger {
	var level slog.Level
	if err := level.UnmarshalText([]byte(env("TRACKER_LOG_LEVEL", "info"))); err != nil {
		level = slog.LevelInfo
	}
	return slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
}

func cmdServe(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fs.String("listen", env("TRACKER_LISTEN", "127.0.0.1:8490"), "")
	defaultWorkers, err := strconv.Atoi(env("TRACKER_WORKERS", "3"))
	if err != nil {
		return fmt.Errorf("TRACKER_WORKERS: %w", err)
	}
	workers := fs.Int("workers", defaultWorkers, "")
	_ = fs.Parse(args)
	if *workers < 1 {
		return errors.New("workers must be at least 1")
	}
	authConfig := auth.Config{
		Issuer:   os.Getenv("TRACKER_OIDC_ISSUER"),
		Audience: os.Getenv("TRACKER_OIDC_AUDIENCE"),
	}
	// Without auth the Host check is the only gate, and the client sets Host.
	if !authConfig.Enabled() && !ingest.LoopbackHost(*listen) {
		return fmt.Errorf("refusing to listen on %s without authentication: set TRACKER_OIDC_ISSUER and TRACKER_OIDC_AUDIENCE, or listen on a loopback address", *listen)
	}
	log := logger()
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()

	authenticator, err := auth.New(ctx, authConfig)
	if err != nil {
		return err
	}
	st, err := store.Open(ctx, databaseURL())
	if err != nil {
		return err
	}
	defer st.Close()
	queued, err := st.QueueCaptures(ctx, extractorVersions(""))
	if err != nil {
		return fmt.Errorf("queue captures: %w", err)
	}
	m := metrics.New()
	proc := processor.New(st, m, log, *workers)
	srv := &http.Server{
		Addr:              *listen,
		Handler:           ingest.New(st, m, log, proc.Wake, authenticator, os.Getenv("TRACKER_EXTENSION_ID")).Handler(),
		ReadHeaderTimeout: 15 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}

	go m.Refresh(ctx, st, 30*time.Second, func(err error) { log.Warn("metrics refresh", "err", err) })
	workersDone := make(chan struct{})
	go func() {
		defer close(workersDone)
		proc.Run(ctx)
	}()
	// ListenAndServe returns as soon as Shutdown starts, not when it has
	// drained, so the store must outlive this rather than that.
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		srv.Shutdown(shutdownCtx)
	}()

	log.Info("serving", "version", version, "listen", *listen, "workers", *workers,
		"extractors", len(extractor.Rules()), "queued", queued, "auth", authenticator.Enabled())
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		stop()
		<-workersDone
		return err
	}
	<-drained
	<-workersDone
	log.Info("stopped")
	return nil
}

func cmdMigrate(ctx context.Context, _ []string) error {
	st, err := store.Open(ctx, databaseURL())
	if err != nil {
		return err
	}
	fmt.Println("migrations applied")
	return st.Close()
}

func cmdReprocess(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("reprocess", flag.ExitOnError)
	name := fs.String("extractor", "", "")
	failed := fs.Bool("failed", false, "")
	all := fs.Bool("all", false, "")
	_ = fs.Parse(args)
	targets := extractorVersions(*name)
	if len(targets) == 0 {
		return fmt.Errorf("no registered extractor matches %q", *name)
	}
	st, err := store.Open(ctx, databaseURL())
	if err != nil {
		return err
	}
	defer st.Close()
	n, err := st.Reprocess(ctx, store.ReprocessOpts{Targets: targets, Failed: *failed, All: *all})
	if err != nil {
		return err
	}
	fmt.Printf("queued %d derivations; a running 'tracker serve' picks them up\n", n)
	return nil
}

func cmdBlob(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errors.New("usage: tracker blob <hash-or-url>")
	}
	st, err := store.Open(ctx, databaseURL())
	if err != nil {
		return err
	}
	defer st.Close()
	hash, err := blobHash(ctx, st, args[0])
	if err != nil {
		return err
	}
	b, err := st.LoadBlob(ctx, hash)
	if errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("no blob %x", hash)
	}
	if err != nil {
		return err
	}
	html, err := blob.Decompress(b.Payload)
	if err != nil {
		return err
	}
	_, err = os.Stdout.Write(html)
	return err
}

// blobHash reads 64 hex characters as a blob hash and anything else as a
// page URL, normalised the way ingest stores it.
func blobHash(ctx context.Context, st *store.Store, ref string) ([]byte, error) {
	if hash, err := hex.DecodeString(ref); err == nil && len(hash) == 32 {
		return hash, nil
	}
	normalized, _, err := urlnorm.Normalize(ref)
	if err != nil {
		return nil, fmt.Errorf("%q is neither a 64-character blob hash nor an http(s) url", ref)
	}
	hash, err := st.LatestCaptureHash(ctx, urlnorm.Hash(normalized))
	if errors.Is(err, store.ErrNotFound) {
		return nil, fmt.Errorf("no capture of %s", normalized)
	}
	return hash, err
}

// extractorVersions lists every registered extractor at its current version,
// or only the one name picks.
func extractorVersions(name string) []store.ExtractorVersion {
	var targets []store.ExtractorVersion
	for _, r := range extractor.Rules() {
		if name == "" || name == r.Extractor {
			targets = append(targets, store.ExtractorVersion{Name: r.Extractor, Version: r.Version})
		}
	}
	return targets
}

func clientConfig() (client.Config, error) {
	path := os.Getenv("TRACKER_TOKEN_PATH")
	if path == "" {
		var err error
		if path, err = client.DefaultTokenPath(); err != nil {
			return client.Config{}, err
		}
	}
	return client.Config{
		ServerURL: env("TRACKER_SERVER_URL", "http://127.0.0.1:8490"),
		Issuer:    os.Getenv("TRACKER_OIDC_ISSUER"),
		ClientID:  os.Getenv("TRACKER_OIDC_CLIENT_ID"),
		TokenPath: path,
	}, nil
}

func newClient(ctx context.Context) (*client.Client, error) {
	cfg, err := clientConfig()
	if err != nil {
		return nil, err
	}
	return client.New(ctx, cfg)
}

func cmdLogin(ctx context.Context, _ []string) error {
	cfg, err := clientConfig()
	if err != nil {
		return err
	}
	return client.Login(ctx, cfg, os.Stdout)
}

func cmdLogout(context.Context, []string) error {
	cfg, err := clientConfig()
	if err != nil {
		return err
	}
	if err := client.Logout(cfg); err != nil {
		return err
	}
	fmt.Println("signed out")
	return nil
}

// read is one command that fetches a value over HTTP and shows it: as text for a
// person, or as JSON with --json.
func read[T any](ctx context.Context, asJSON bool, fetch func(*client.Client) (T, error), show func(T) error) error {
	c, err := newClient(ctx)
	if err != nil {
		return err
	}
	v, err := fetch(c)
	if err != nil {
		return err
	}
	if !asJSON {
		return show(v)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

func cmdStats(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("stats", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "")
	_ = fs.Parse(args)
	fetch := func(c *client.Client) (store.Stats, error) { return c.Stats(ctx) }
	return read(ctx, *asJSON, fetch, func(stats store.Stats) error {
		w := tabwriter.NewWriter(os.Stdout, 0, 8, 2, ' ', 0)
		fmt.Fprintf(w, "urls\t%d\npage views\t%d\nactivity spans\t%d\nactive time\t%s\n",
			stats.URLs, stats.PageViews, stats.ActivitySpans, (time.Duration(stats.ActiveSeconds) * time.Second).Round(time.Minute))
		fmt.Fprintf(w, "blobs\t%d\t(%s raw, %s stored)\ncaptures\t%d\n",
			stats.Blobs, humanBytes(stats.BlobRawBytes), humanBytes(stats.BlobStoredBytes), stats.Captures)
		for _, status := range []string{store.StatusPending, store.StatusRunning, store.StatusDone, store.StatusFailed} {
			fmt.Fprintf(w, "derivations %s\t%d\n", status, stats.Derivations[status])
		}
		for name, n := range stats.Records {
			fmt.Fprintf(w, "records %s\t%d\n", name, n)
		}
		return w.Flush()
	})
}

func cmdSearch(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("search", flag.ExitOnError)
	name := fs.String("extractor", "", "")
	limit := fs.Int("limit", 20, "")
	asJSON := fs.Bool("json", false, "")
	_ = fs.Parse(args)
	o := store.SearchOpts{Query: strings.TrimSpace(strings.Join(fs.Args(), " ")), Extractor: *name, Limit: *limit}
	if o.Query == "" {
		return errors.New("usage: tracker search [--extractor name] [--limit n] [--json] <query>")
	}
	fetch := func(c *client.Client) ([]store.Hit, error) { return c.Search(ctx, o) }
	return read(ctx, *asJSON, fetch, func(hits []store.Hit) error {
		for _, h := range hits {
			fmt.Printf("%d  [%s]  %s\n    %s\n    %s\n", h.ID, h.Extractor, h.Title, h.CanonicalURL, describeVisits(h.Visits))
			if h.Snippet != "" {
				fmt.Printf("    %s\n", h.Snippet)
			}
		}
		if len(hits) == 0 {
			fmt.Println("no results")
		}
		return nil
	})
}

func cmdShow(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("show", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "")
	_ = fs.Parse(args)
	id, err := strconv.ParseInt(fs.Arg(0), 10, 64)
	if fs.NArg() != 1 || err != nil {
		return errors.New("usage: tracker show [--json] <record-id>")
	}
	fetch := func(c *client.Client) (store.RecordDetail, error) { return c.Record(ctx, id) }
	return read(ctx, *asJSON, fetch, func(rec store.RecordDetail) error {
		fmt.Printf("%s\n%s\n[%s]  %s\n\n%s\n", rec.Title, rec.CanonicalURL, rec.Extractor, describeVisits(rec.Visits), rec.SearchText)
		return nil
	})
}

func cmdVisits(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("visits", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "")
	_ = fs.Parse(args)
	if fs.NArg() != 1 {
		return errors.New("usage: tracker visits [--json] <url>")
	}
	fetch := func(c *client.Client) (client.PageVisits, error) { return c.Visits(ctx, fs.Arg(0)) }
	return read(ctx, *asJSON, fetch, func(page client.PageVisits) error {
		fmt.Printf("%s\n%s\n", page.URL, describeVisits(page.Visits))
		return nil
	})
}

func cmdTime(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("time", flag.ExitOnError)
	since := fs.String("since", "24h", "")
	until := fs.String("until", "0s", "")
	by := fs.String("by", "host", "")
	asJSON := fs.Bool("json", false, "")
	_ = fs.Parse(args)
	if fs.NArg() != 0 {
		return errors.New("usage: tracker time [--since 24h] [--until when] [--by host|app|category] [--json]")
	}
	now := time.Now()
	from, err := pointInTime(*since, now)
	if err != nil {
		return err
	}
	to, err := pointInTime(*until, now)
	if err != nil {
		return err
	}
	fetch := func(c *client.Client) ([]store.TimeRow, error) {
		return c.Time(ctx, store.TimeOpts{From: from, To: to, By: *by})
	}
	return read(ctx, *asJSON, fetch, func(rows []store.TimeRow) error {
		if len(rows) == 0 {
			fmt.Println("no active time")
		}
		w := tabwriter.NewWriter(os.Stdout, 0, 8, 2, ' ', 0)
		for _, r := range rows {
			fmt.Fprintf(w, "%s\t%s\n", r.Key, activeTime(r.ActiveSeconds))
		}
		return w.Flush()
	})
}

func cmdForget(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("forget", flag.ExitOnError)
	host := fs.String("host", "", "")
	_ = fs.Parse(args)
	target := store.ForgetTarget{Host: *host}
	switch {
	case *host == "" && fs.NArg() == 1:
		target.URL = fs.Arg(0)
	case *host == "" || fs.NArg() != 0:
		return errors.New("usage: tracker forget <url> | tracker forget --host <host>")
	}
	c, err := newClient(ctx)
	if err != nil {
		return err
	}
	f, err := c.Forget(ctx, target)
	if err != nil {
		return err
	}
	fmt.Printf("forgot %d page views, %d spans, %d captures, %d blobs, %d records\n",
		f.PageViews, f.Spans, f.Captures, f.Blobs, f.Records)
	return nil
}

// cmdHealthcheck is the container's healthcheck: the image has no shell or
// HTTP client to run one with.
func cmdHealthcheck(ctx context.Context, _ []string) error {
	return client.Healthy(ctx, env("TRACKER_SERVER_URL", "http://127.0.0.1:8490"))
}

// pointInTime reads a duration back from now (90m, 24h, 7d) or a date, which
// means its local midnight.
func pointInTime(s string, now time.Time) (time.Time, error) {
	if days, ok := strings.CutSuffix(s, "d"); ok {
		if n, err := strconv.Atoi(days); err == nil {
			return now.AddDate(0, 0, -n), nil
		}
	}
	if d, err := time.ParseDuration(s); err == nil {
		return now.Add(-d), nil
	}
	if t, err := time.ParseInLocation(time.DateOnly, s, time.Local); err == nil {
		return t, nil
	}
	return time.Time{}, fmt.Errorf("%q is neither a duration like 24h or 7d nor a date like 2026-10-01", s)
}

func describeVisits(v store.Visits) string {
	if v.LastAt == nil {
		return "no visits on file"
	}
	return fmt.Sprintf("visited %d×, last %s, %s", v.Count, v.LastAt.Local().Format(time.DateOnly), activeTime(v.ActiveSeconds))
}

func activeTime(seconds int64) string {
	switch minutes := (seconds + 30) / 60; {
	case minutes == 0:
		return "<1 min"
	case minutes < 60:
		return fmt.Sprintf("%d min", minutes)
	default:
		return fmt.Sprintf("%d h %d min", minutes/60, minutes%60)
	}
}

func humanBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for m := n / unit; m >= unit; m /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(n)/float64(div), "KMGTPE"[exp])
}
