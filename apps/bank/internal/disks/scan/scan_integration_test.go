package scan

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aquitano/aqt/apps/bank/internal/disks/config"
	"github.com/aquitano/aqt/apps/bank/internal/disks/disk"
	"github.com/aquitano/aqt/apps/bank/internal/ref"
	"github.com/aquitano/aqt/apps/bank/internal/search"
	"github.com/aquitano/aqt/apps/bank/internal/store"
	"github.com/aquitano/aqt/apps/bank/internal/storetest"
	"github.com/aquitano/aqt/packages/go/extract"
	"github.com/aquitano/aqt/packages/go/pgschema/pgschematest"
)

// openScan opens a scan of the volume first scanned, for a test that drives
// its phases itself. A test that fails before finish leaves it to the cleanup.
func openScan(t *testing.T, st *store.Store, first Result, mountRoot, root string) (*store.Scan, *run, func(context.Context, string) error) {
	t.Helper()
	sc, err := st.StartScan(t.Context(), first.Volume, root)
	if err != nil {
		t.Fatal(err)
	}
	var once sync.Once
	finish := func(ctx context.Context, status string) error {
		var err error
		once.Do(func() { err = sc.Finish(ctx, status, ctx.Err()) })
		return err
	}
	t.Cleanup(func() { _ = finish(context.Background(), "interrupted") })
	return sc, &run{sc: localScan{sc}, log: slog.New(slog.DiscardHandler), mountRoot: mountRoot,
		folders: config.NewFolders(mountRoot, config.Default().Rules(first.Volume.ID, first.Volume.Label)), textsRead: map[int64]bool{}}, finish
}

func write(t *testing.T, root, rel, body string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// testVolume stands in for a disk; every test has a schema of its own.
var testVolume = disk.Fingerprint{FS: "TEST", Serial: "7E57", Label: "Test", DeviceSerial: "test-device", StableIDs: true}

// scanAt runs a scan with the temporary folder standing in for a volume root,
// so the test needs neither a spare disk nor Windows.
func scanAt(t *testing.T, st *store.Store, root string, fp disk.Fingerprint, with ...func(*Options)) Result {
	t.Helper()
	o := Options{
		Path:   root,
		locate: func(string) (disk.Volume, []string, error) { return disk.Volume{Fingerprint: fp, Root: root}, nil, nil },
	}
	for _, f := range with {
		f(&o)
	}
	res, err := Run(context.Background(), catalogueOf(st), o)
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != "complete" {
		t.Fatalf("status %q", res.Status)
	}
	return res
}

func find(t *testing.T, st *store.Store, query string) store.Hit {
	t.Helper()
	hits, err := st.Search(context.Background(), store.SearchOptions{Query: query})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) == 0 {
		t.Fatalf("search %q found nothing", query)
	}
	return hits[0]
}

func TestScanKeepsIdentityAcrossMoves(t *testing.T) {
	eachTransport(t, testScanKeepsIdentityAcrossMoves)
}

func testScanKeepsIdentityAcrossMoves(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	ctx := context.Background()
	root := t.TempDir()
	write(t, root, "docs/Werkstudentenvertrag Element.pdf", "signed contract")
	write(t, root, "docs/copy.pdf", "signed contract")
	write(t, root, "photos/MinecraftServer.rar", "world")
	write(t, root, "projects/web/node_modules/x.js", "dependency")
	write(t, root, "notes.txt", "hello")
	fp := disk.Fingerprint{FS: "TEST", Serial: fmt.Sprintf("%X", time.Now().UnixNano()), Label: "Test", DeviceSerial: "test-device", StableIDs: true}

	first := scanAt(t, st, root, fp)
	if first.Counts.Hashed != 4 || first.Counts.Duplicates != 1 {
		t.Fatalf("first scan hashed %d with %d duplicates, want 4 and 1", first.Counts.Hashed, first.Counts.Duplicates)
	}
	contract := find(t, st, "werkstudent")
	if contract.Path != "/docs/Werkstudentenvertrag Element.pdf" {
		t.Fatalf("fragment search found %s", contract.Path)
	}
	if hit := find(t, st, "minecraft"); hit.Path != "/photos/MinecraftServer.rar" {
		t.Fatalf("word search found %s", hit.Path)
	}
	dupes, _, err := st.Dupes(ctx, 0, false, 10)
	if err != nil || len(dupes) != 1 || dupes[0].Copies != 2 {
		t.Fatalf("dupes %+v, %v", dupes, err)
	}
	groups, err := st.SkipGroups(ctx, first.ScanID)
	excluded := slices.IndexFunc(groups, func(g store.SkipGroup) bool { return g.Reason == "excluded" })
	if err != nil || excluded < 0 || groups[excluded].Count != 1 || groups[excluded].Example != "/projects/web/node_modules" {
		t.Fatalf("skips %+v, %v", groups, err)
	}

	notes := find(t, st, "notes")
	if err := os.Rename(filepath.Join(root, "docs"), filepath.Join(root, "papers")); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(root, "notes.txt"), filepath.Join(root, "renamed.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(root, "papers", "copy.pdf")); err != nil {
		t.Fatal(err)
	}
	write(t, root, "photos/MinecraftServer.rar", "a bigger world")

	second := scanAt(t, st, root, fp)
	wantHashes := int64(1)
	observed, err := disk.Stat(filepath.Join(root, "renamed.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if !observed.Changed.IsZero() {
		wantHashes++
	}
	if second.Counts.Hashed != wantHashes {
		t.Errorf("second scan hashed %d files, want %d", second.Counts.Hashed, wantHashes)
	}
	if moved := find(t, st, "werkstudent"); moved.ID != contract.ID || moved.Path != "/papers/Werkstudentenvertrag Element.pdf" {
		t.Errorf("file in a renamed folder: %+v, want id %d under /papers", moved, contract.ID)
	}
	if renamed := find(t, st, "renamed"); renamed.ID != notes.ID || renamed.Ref != notes.Ref {
		t.Errorf("renamed file: id %d ref %s, want id %d ref %s", renamed.ID, renamed.Ref, notes.ID, notes.Ref)
	}
	if gone := find(t, st, "copy"); !gone.Missing {
		t.Errorf("deleted file not marked missing: %+v", gone)
	}
	if second.Counts.Missing != 1 {
		t.Errorf("second scan missing %d, want 1", second.Counts.Missing)
	}
}

func TestDeletedFolderTakesItsFilesAlong(t *testing.T) {
	eachTransport(t, testDeletedFolderTakesItsFilesAlong)
}

func testDeletedFolderTakesItsFilesAlong(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	root := t.TempDir()
	write(t, root, "old/report.txt", "quarterly")
	write(t, root, "old/sub/deep.txt", "quarterly")
	write(t, root, "keep.txt", "quarterly")
	scanAt(t, st, root, testVolume)
	if err := os.RemoveAll(filepath.Join(root, "old")); err != nil {
		t.Fatal(err)
	}

	res := scanAt(t, st, root, testVolume)
	if res.Counts.Missing != 4 {
		t.Errorf("missing %d, want the folder, its subfolder and both files", res.Counts.Missing)
	}
	if hit := find(t, st, "deep"); !hit.Missing {
		t.Errorf("a file two levels below a deleted folder still reads as present: %+v", hit)
	}
	if dupes, _, err := st.Dupes(context.Background(), 0, false, 10); err != nil || len(dupes) != 0 {
		t.Errorf("deleted copies still count as duplicates: %+v, %v", dupes, err)
	}
}

// A backup rotation: Latest becomes Old/2025 and Staging takes Latest's name,
// so the old path of one folder is now another folder's.
func TestRotatedFoldersKeepTheirFiles(t *testing.T) {
	eachTransport(t, testRotatedFoldersKeepTheirFiles)
}

func testRotatedFoldersKeepTheirFiles(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	root := t.TempDir()
	write(t, root, "Data/Latest/monday.txt", "monday")
	write(t, root, "Data/Staging/tuesday.txt", "tuesday")
	scanAt(t, st, root, testVolume)
	if err := os.MkdirAll(filepath.Join(root, "Old"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, mv := range [][2]string{{"Data/Latest", "Old/2025"}, {"Data/Staging", "Data/Latest"}} {
		if err := os.Rename(filepath.Join(root, filepath.FromSlash(mv[0])), filepath.Join(root, filepath.FromSlash(mv[1]))); err != nil {
			t.Fatal(err)
		}
	}

	res := scanAt(t, st, root, testVolume)
	if res.Counts.Hashed != 0 || res.Counts.Missing != 0 {
		t.Errorf("rotation hashed %d and lost %d, want nothing either way", res.Counts.Hashed, res.Counts.Missing)
	}
	for query, want := range map[string]string{"monday": "/Old/2025/monday.txt", "tuesday": "/Data/Latest/tuesday.txt"} {
		if hit := find(t, st, query); hit.Path != want || hit.Missing {
			t.Errorf("%s: %s (missing %v), want %s", query, hit.Path, hit.Missing, want)
		}
	}
}

func TestExclusionAddedAfterListingStopsHashing(t *testing.T) {
	eachTransport(t, testExclusionAddedAfterListingStopsHashing)
}

func testExclusionAddedAfterListingStopsHashing(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	root := t.TempDir()
	write(t, root, "disk.iso", "image")
	write(t, root, "notes.txt", "notes")
	scanAt(t, st, root, testVolume, func(o *Options) { o.NoHash = true })

	res := scanAt(t, st, root, testVolume, func(o *Options) { o.Config = config.Config{Exclude: []string{"*.iso"}} })
	if res.Counts.Hashed != 1 {
		t.Errorf("hashed %d files, want only notes.txt", res.Counts.Hashed)
	}
	if iso := find(t, st, "disk"); iso.Ref != "" {
		t.Errorf("an excluded file was read: %+v", iso)
	}
}

// The second of two hard links in a folder keeps its path as identity. Once
// the first is gone, the second keeps its own row; created again, the first
// gets its row back.
func TestReappearingHardLinkScans(t *testing.T) { eachTransport(t, testReappearingHardLinkScans) }

func testReappearingHardLinkScans(t *testing.T, catalogue newCatalogue) {
	st, dsn := catalogue(t)
	root := t.TempDir()
	a, b := filepath.Join(root, "a.txt"), filepath.Join(root, "b.txt")
	write(t, root, "a.txt", "linked")
	if err := os.Link(a, b); err != nil {
		t.Skipf("no hard links here: %v", err)
	}
	scanAt(t, st, root, testVolume)
	if err := os.Remove(a); err != nil {
		t.Fatal(err)
	}
	scanAt(t, st, root, testVolume)
	if n := pgschematest.QueryInt(t, dsn, "select count(*) from entries where name = 'b.txt'"); n != 1 {
		t.Fatalf("b.txt has %d rows, want one", n)
	}
	if err := os.Link(b, a); err != nil {
		t.Fatal(err)
	}
	scanAt(t, st, root, testVolume)
	scanAt(t, st, root, testVolume)
}

// livePaths fails unless the present hits for query are exactly want, and
// when one path has two rows.
func livePaths(t *testing.T, st *store.Store, query string, want ...string) map[string]store.Hit {
	t.Helper()
	hits, err := st.Search(context.Background(), store.SearchOptions{Query: query, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	live := map[string]store.Hit{}
	for _, h := range hits {
		if seen[h.Path] {
			t.Fatalf("two rows for %s: %+v", h.Path, hits)
		}
		seen[h.Path] = true
		if !h.Missing {
			live[h.Path] = h
		}
	}
	if len(live) != len(want) {
		t.Fatalf("live paths %+v, want %v", live, want)
	}
	for _, p := range want {
		if _, ok := live[p]; !ok {
			t.Fatalf("missing live path %s: %+v", p, hits)
		}
	}
	return live
}

// scanUnder scans only the folder rel below the volume root.
func scanUnder(t *testing.T, st *store.Store, root string, rel ...string) Result {
	t.Helper()
	return scanAt(t, st, root, testVolume, func(o *Options) {
		o.Path = filepath.Join(append([]string{root}, rel...)...)
		o.locate = func(string) (disk.Volume, []string, error) {
			return disk.Volume{Fingerprint: testVolume, Root: root}, rel, nil
		}
	})
}

func TestCrossDirectoryHardLinksKeepTheirPaths(t *testing.T) {
	eachTransport(t, testCrossDirectoryHardLinksKeepTheirPaths)
}

func testCrossDirectoryHardLinksKeepTheirPaths(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	ctx := context.Background()
	root := t.TempDir()
	write(t, root, "a/nested/linked.txt", "shared bytes")
	if err := os.Mkdir(filepath.Join(root, "b"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(root, "a", "nested", "linked.txt"), filepath.Join(root, "b", "linked.txt")); err != nil {
		t.Skipf("no hard links here: %v", err)
	}
	a, b := "/a/nested/linked.txt", "/b/linked.txt"
	scanAt(t, st, root, testVolume)
	first := livePaths(t, st, "linked", a, b)
	if first[a].Ref == "" || first[a].Ref != first[b].Ref {
		t.Fatalf("hard links have different content: %+v", first)
	}
	for _, rel := range [][]string{{"b"}, {"a", "nested"}, {"a"}, nil, {"b"}, nil} {
		scanUnder(t, st, root, rel...)
		for p, h := range livePaths(t, st, "linked", a, b) {
			if h.ID != first[p].ID || h.Ref != first[p].Ref {
				t.Fatalf("scan of %v changed %s from %+v to %+v", rel, p, first[p], h)
			}
		}
	}
	owner, err := st.Entry(ctx, first[a].ID)
	if err != nil {
		t.Fatal(err)
	}
	if owner.FileID == nil {
		a, b = b, a
	}
	if err := os.Remove(filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(a, "/")))); err != nil {
		t.Fatal(err)
	}
	scanAt(t, st, root, testVolume)
	remaining := livePaths(t, st, "linked", b)[b]
	if err := os.Rename(filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(b, "/"))), filepath.Join(root, "linked-renamed.txt")); err != nil {
		t.Fatal(err)
	}
	res := scanAt(t, st, root, testVolume)
	observed, err := disk.Stat(filepath.Join(root, "linked-renamed.txt"))
	if err != nil {
		t.Fatal(err)
	}
	var wantHashes int64
	if !observed.Changed.IsZero() {
		wantHashes = 1
	}
	if renamed := livePaths(t, st, "linked", "/linked-renamed.txt")["/linked-renamed.txt"]; renamed.Ref != remaining.Ref || res.Counts.Hashed != wantHashes {
		t.Fatalf("renamed remaining link %+v after hashing %d files, want ref %s and %d hashes", renamed, res.Counts.Hashed, remaining.Ref, wantHashes)
	}
}

// Only the destination is scanned and another link still holds the file. The
// owner's path is gone, so its row moves.
func TestMovedHardLinkKeepsItsRow(t *testing.T) { eachTransport(t, testMovedHardLinkKeepsItsRow) }

func testMovedHardLinkKeepsItsRow(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	root := t.TempDir()
	write(t, root, "old/moving.bin", "linked bytes")
	for _, dir := range []string{"new", "other"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Link(filepath.Join(root, "old", "moving.bin"), filepath.Join(root, "other", "keep.bin")); err != nil {
		t.Skipf("no hard links here: %v", err)
	}
	scanAt(t, st, root, testVolume)
	before := livePaths(t, st, "moving", "/old/moving.bin")["/old/moving.bin"]
	if err := os.Rename(filepath.Join(root, "old", "moving.bin"), filepath.Join(root, "new", "moving.bin")); err != nil {
		t.Fatal(err)
	}
	res := scanUnder(t, st, root, "new")
	observed, err := disk.Stat(filepath.Join(root, "new", "moving.bin"))
	if err != nil {
		t.Fatal(err)
	}
	var wantHashes int64
	if !observed.Changed.IsZero() {
		wantHashes = 1
	}
	if after := livePaths(t, st, "moving", "/new/moving.bin")["/new/moving.bin"]; after.ID != before.ID || after.Ref != before.Ref || res.Counts.Hashed != wantHashes {
		t.Fatalf("moved link %+v after hashing %d files, want row %d ref %s and %d hashes", after, res.Counts.Hashed, before.ID, before.Ref, wantHashes)
	}
}

// A path kept as a link that went missing and then received the file by a
// rename keeps its row, and the file's old path stops counting as present.
func TestRenameOntoAMissingLinkVacatesTheOldPath(t *testing.T) {
	eachTransport(t, testRenameOntoAMissingLinkVacatesTheOldPath)
}

func testRenameOntoAMissingLinkVacatesTheOldPath(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	root := t.TempDir()
	write(t, root, "a/vacate.bin", "linked bytes")
	if err := os.Mkdir(filepath.Join(root, "b"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(filepath.Join(root, "a", "vacate.bin"), filepath.Join(root, "b", "vacate.bin")); err != nil {
		t.Skipf("no hard links here: %v", err)
	}
	scanAt(t, st, root, testVolume)
	if err := os.Remove(filepath.Join(root, "b", "vacate.bin")); err != nil {
		t.Fatal(err)
	}
	scanUnder(t, st, root, "b")
	if err := os.Rename(filepath.Join(root, "a", "vacate.bin"), filepath.Join(root, "b", "vacate.bin")); err != nil {
		t.Fatal(err)
	}
	scanUnder(t, st, root, "b")
	livePaths(t, st, "vacate", "/b/vacate.bin")
}

// A path that cannot be reopened, here a folder name that is not valid
// UTF-8, neither fails the scan nor gives up its row to another link.
func TestHardLinksUnderInvalidNamesKeepTheirPaths(t *testing.T) {
	eachTransport(t, testHardLinksUnderInvalidNamesKeepTheirPaths)
}

func testHardLinksUnderInvalidNamesKeepTheirPaths(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	root := t.TempDir()
	write(t, root, "b/linked.bin", "linked bytes")
	for _, dir := range []string{"a\xff", "c\xff"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0o755); err != nil {
			t.Skipf("no invalid UTF-8 names here: %v", err)
		}
		if err := os.Link(filepath.Join(root, "b", "linked.bin"), filepath.Join(root, dir, "linked.bin")); err != nil {
			t.Skipf("no hard links here: %v", err)
		}
	}
	scanAt(t, st, root, testVolume)
	livePaths(t, st, "linked", "/a\uFFFD/linked.bin", "/b/linked.bin", "/c\uFFFD/linked.bin")
}

func zipOf(t *testing.T, files map[string]string) string {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, name := range slices.Sorted(maps.Keys(files)) {
		w, err := zw.Create(name)
		if err == nil {
			_, err = w.Write([]byte(files[name]))
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.String()
}

// Two copies of one backup zip are read once, and a hit inside it names both.
// Once both copies are rewritten, the old listing is found as a previous
// version, which --current leaves out.
func TestArchivesAreListedOncePerContent(t *testing.T) {
	eachTransport(t, testArchivesAreListedOncePerContent)
}

func testArchivesAreListedOncePerContent(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	ctx := context.Background()
	root := t.TempDir()
	server := zipOf(t, map[string]string{"server.properties": "motd=hi", "deeper.zip": zipOf(t, map[string]string{"x.txt": "x"})})
	backup := zipOf(t, map[string]string{"world/level.dat": "level", "MinecraftServer.zip": server})
	write(t, root, "Backups/Minecraft.zip", backup)
	write(t, root, "Old/Minecraft copy.zip", backup)
	// A tar header can carry a year Postgres cannot store.
	write(t, root, "Backups/odd.tar", tarOf(t, "future.txt", time.Date(300_000, 1, 1, 0, 0, 0, 0, time.UTC)))
	withArchives := func(o *Options) { o.Config = config.Default() }

	first := scanAt(t, st, root, testVolume, withArchives)
	if first.Counts.Archives != 2 || first.Counts.Members != 5 {
		t.Fatalf("listed %d archives with %d members, want 2 with 5", first.Counts.Archives, first.Counts.Members)
	}
	hits, err := st.SearchMembers(ctx, store.SearchOptions{Query: "server properties", Match: search.All})
	if err != nil || len(hits) != 1 {
		t.Fatalf("members %+v, %v", hits, err)
	}
	if hits[0].Path != "MinecraftServer.zip :: server.properties" || len(hits[0].Archive) != 2 {
		t.Errorf("hit %s in %d copies, want the nested path in both", hits[0].Path, len(hits[0].Archive))
	}
	skips, err := st.Skips(ctx, first.ScanID, "too_deep", "", 10)
	if err != nil || len(skips) != 1 || skips[0].Path != "/Backups/Minecraft.zip :: MinecraftServer.zip :: deeper.zip" {
		t.Errorf("too_deep skips %+v, %v", skips, err)
	}

	if again := scanAt(t, st, root, testVolume, withArchives); again.Counts.Archives != 0 {
		t.Errorf("a rescan listed %d archives again", again.Counts.Archives)
	}

	rewritten := zipOf(t, map[string]string{"world/level.dat": "a newer level"})
	write(t, root, "Backups/Minecraft.zip", rewritten)
	write(t, root, "Old/Minecraft copy.zip", rewritten)
	scanAt(t, st, root, testVolume, withArchives)
	hits, err = st.SearchMembers(ctx, store.SearchOptions{Query: "server properties", Match: search.All})
	if err != nil || len(hits) != 1 || len(hits[0].Archive) != 2 || hits[0].Archive[0].Version != store.VersionPrevious {
		t.Errorf("members of a rewritten archive: %+v, %v; want both copies as previous versions", hits, err)
	}
	if hits, err := st.SearchMembers(ctx, store.SearchOptions{Query: "server properties", Current: true}); err != nil || len(hits) != 0 {
		t.Errorf("members of a rewritten archive found with --current: %+v, %v", hits, err)
	}
}

func tarOf(t *testing.T, name string, modified time.Time) string {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, ModTime: modified, Format: tar.FormatPAX}); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.String()
}

// Documents are read once per content and found by their words; configuration
// keeps its name only, and text past the cap is kept and marked.
func TestDocumentsAreReadForTheirWords(t *testing.T) {
	eachTransport(t, testDocumentsAreReadForTheirWords)
}

func testDocumentsAreReadForTheirWords(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	ctx := context.Background()
	root := t.TempDir()
	write(t, root, "Verträge/Werkstudent.txt", "Arbeitszeit <zwanzig> Stunden & pro Woche")
	write(t, root, "Backup/Werkstudent copy.txt", "Arbeitszeit <zwanzig> Stunden & pro Woche")
	write(t, root, "project/settings.json", `{"note": "Stunden pro Woche"}`)
	write(t, root, "long.md", strings.Repeat("lang ", extract.MaxChars/4))
	// Too short for the PDF reader: a broken file, not a disk error.
	write(t, root, "stub.pdf", "%PDF-1.4")

	res := scanAt(t, st, root, testVolume)
	if res.Counts.Texts != 3 {
		t.Fatalf("read %d documents, want the contract once, long.md and stub.pdf", res.Counts.Texts)
	}
	if failed, err := st.Skips(ctx, res.ScanID, "text_failed", "", 10); err != nil || len(failed) != 1 {
		t.Errorf("text_failed skips %+v, %v; want stub.pdf", failed, err)
	}
	hits, err := st.SearchDiskTexts(ctx, store.SearchOptions{Query: "stunden woche"})
	if err != nil || len(hits) != 1 {
		t.Fatalf("text hits %+v, %v; want only the contract, not settings.json", hits, err)
	}
	if len(hits[0].Places) != 2 || !strings.Contains(hits[0].Snippet, "<zwanzig> Stunden & pro Woche") {
		t.Errorf("hit %+v, want both copies and a snippet with the words", hits[0])
	}
	long, err := st.Text(ctx, find(t, st, "long").ID, ref.Content{})
	if err != nil || long.Status != "truncated" || long.Chars > extract.MaxChars {
		t.Errorf("long.md: %s with %d characters, %v; want truncated at the cap", long.Status, long.Chars, err)
	}
}

// The size cap is a skip, not a property of the content: raising it reads the
// document on the next scan.
func TestOversizedDocumentsWaitForTheCap(t *testing.T) {
	st, _ := storetest.NewNamed(t)
	root := t.TempDir()
	write(t, root, "report.txt", "quarterly figures for the board")
	capped := func(o *Options) { o.Config.Text.MaxBytes = 10 }

	first := scanAt(t, st, root, testVolume, capped)
	skips, err := st.Skips(context.Background(), first.ScanID, "too_big", "", 10)
	if first.Counts.Texts != 0 || err != nil || len(skips) != 1 {
		t.Fatalf("read %d documents with skips %+v, %v; want none read and report.txt too big", first.Counts.Texts, skips, err)
	}
	if again := scanAt(t, st, root, testVolume); again.Counts.Texts != 1 {
		t.Errorf("without the cap read %d documents, want report.txt", again.Counts.Texts)
	}
}

// A scan's log tells its story: the start, each phase with its time and
// counts, each document at debug, the end. The phase times reach the history.
func TestScanLogsItsPhases(t *testing.T) { eachTransport(t, testScanLogsItsPhases) }

func testScanLogsItsPhases(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	root := t.TempDir()
	write(t, root, "notes.txt", "meeting notes")
	var buf bytes.Buffer
	log := slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	res := scanAt(t, st, root, testVolume, func(o *Options) { o.Log = log })

	var messages []string
	for line := range strings.Lines(buf.String()) {
		var rec struct {
			Msg  string `json:"msg"`
			Scan int64  `json:"scan"`
		}
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("not a JSON record: %q", line)
		}
		if rec.Scan != res.ScanID {
			t.Errorf("record %q carries scan %d, want %d", rec.Msg, rec.Scan, res.ScanID)
		}
		messages = append(messages, rec.Msg)
	}
	for _, want := range []string{"scan started", "phase finished", "file hashed", "document read", "scan finished"} {
		if !slices.Contains(messages, want) {
			t.Errorf("no %q record in %q", want, messages)
		}
	}
	history, err := st.Scans(context.Background(), "", 1)
	if err != nil || len(history) != 1 || res.Phases.Hash == 0 || history[0].Phases.Hash != res.Phases.Hash.Truncate(time.Millisecond) {
		t.Errorf("history %+v, %v; want the scan with its phase times, in milliseconds, %+v", history, err, res.Phases)
	}
}

func TestDocumentReadFailureTriesAnotherCopy(t *testing.T) {
	st, dsn := storetest.NewNamed(t)
	ctx := context.Background()
	root := t.TempDir()
	write(t, root, "a.txt", "the same searchable contract")
	write(t, root, "b.txt", "the same searchable contract")
	first := scanAt(t, st, root, testVolume, func(o *Options) { o.Config.Text.MaxBytes = 1 })
	sc, r, finish := openScan(t, st, first, root, "")
	if err := os.Remove(filepath.Join(root, "a.txt")); err != nil {
		t.Fatal(err)
	}
	r.text = extract.Options{}
	if err := r.readTexts(ctx); err != nil {
		t.Fatal(err)
	}
	if err := finish(ctx, "complete"); err != nil {
		t.Fatal(err)
	}
	if n := pgschematest.QueryInt(t, dsn, "select count(*) from texts where status = 'ok' and text = $1", "the same searchable contract"); n != 1 {
		t.Errorf("successful copies stored %d texts, want one", n)
	}
	if n := pgschematest.QueryInt(t, dsn, "select count(*) from texts where status = 'failed'"); n != 0 {
		t.Errorf("temporary read failure stored %d permanent failures", n)
	}
	if skips, err := st.Skips(ctx, sc.ID, "unreadable", "", 10); err != nil || len(skips) != 1 || skips[0].Path != "/a.txt" {
		t.Errorf("unreadable skips %+v, %v; want only a.txt", skips, err)
	}
}

func TestCancelledDocumentReadRemainsPending(t *testing.T) {
	st, dsn := storetest.NewNamed(t)
	root := t.TempDir()
	write(t, root, "report.txt", "a contract to retry after cancellation")
	first := scanAt(t, st, root, testVolume, func(o *Options) { o.Config.Text.MaxBytes = 1 })
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	_, r, finish := openScan(t, st, first, root, "")
	r.o.Progress = func(Progress) { cancel() }
	if err := r.readTexts(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled read: %v", err)
	}
	if err := finish(ctx, "interrupted"); err != nil {
		t.Fatal(err)
	}
	if n := pgschematest.QueryInt(t, dsn, "select count(*) from texts"); n != 0 {
		t.Fatalf("cancelled read stored %d terminal texts", n)
	}
	if again := scanAt(t, st, root, testVolume); again.Counts.Texts != 1 {
		t.Errorf("resumed scan read %d documents, want one", again.Counts.Texts)
	}
}

// A scan stopped partway keeps what it finished. Running it again walks the
// tree again but opens only the files it did not hash and the documents it
// did not read.
func TestRerunAfterInterruptionReadsOnlyUnfinishedWork(t *testing.T) {
	eachTransport(t, testRerunAfterInterruptionReadsOnlyUnfinishedWork)
}

func testRerunAfterInterruptionReadsOnlyUnfinishedWork(t *testing.T, catalogue newCatalogue) {
	st, _ := catalogue(t)
	root := t.TempDir()
	for _, name := range []string{"a", "b", "c", "d"} {
		write(t, root, name+".txt", "notes about "+name)
	}
	// run scans until its stopAt-th file open, which it cancels.
	run := func(stopAt int) (Result, []string) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var opened []string
		o := at(root)
		o.hold = func(path string) (*disk.Held, error) {
			opened = append(opened, filepath.Base(path))
			if len(opened) == stopAt {
				cancel()
				return nil, ctx.Err()
			}
			return disk.Hold(path)
		}
		res, err := Run(ctx, catalogueOf(st), o)
		if err != nil {
			t.Fatal(err)
		}
		return res, opened
	}
	first, opened := run(3)
	if first.Status != "interrupted" || first.Counts.Hashed != 2 || !slices.Equal(opened, []string{"a.txt", "b.txt", "c.txt"}) {
		t.Fatalf("first scan %s hashed %d, opened %q; want it stopped while opening c.txt", first.Status, first.Counts.Hashed, opened)
	}
	second, opened := run(4)
	if second.Status != "interrupted" || second.Counts.Hashed != 2 || second.Counts.Texts != 1 ||
		!slices.Equal(opened, []string{"c.txt", "d.txt", "a.txt", "b.txt"}) {
		t.Fatalf("second scan %s hashed %d, read %d, opened %q; want c and d hashed, a read", second.Status,
			second.Counts.Hashed, second.Counts.Texts, opened)
	}
	third, opened := run(0)
	if third.Status != "complete" || third.Counts.Hashed != 0 || third.Counts.Texts != 3 ||
		!slices.Equal(opened, []string{"b.txt", "c.txt", "d.txt"}) {
		t.Errorf("third scan %s hashed %d, read %d, opened %q; want b, c and d read and nothing hashed", third.Status,
			third.Counts.Hashed, third.Counts.Texts, opened)
	}
}
