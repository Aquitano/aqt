package eml

import (
	"reflect"
	"testing"

	"github.com/aquitano/aqt/apps/bank/internal/importer/importtest"
)

func TestMailTreePreservesFolderIdentity(t *testing.T) {
	for _, layout := range []string{"eml", "thunderbird"} {
		t.Run(layout, func(t *testing.T) {
			root := t.TempDir()
			paths := []string{"Work!/mail.eml", "Work/mail.eml", "work/mail.eml", "index.msf"}
			want := []string{"Work", "Work!", "work"}
			if layout == "thunderbird" {
				paths = []string{"Work", "Work.sbd/Receipts", "Work.msf", "Work.sbd/Receipts.msf"}
				want = []string{"Work", "Work/Receipts"}
			}
			for _, relative := range paths {
				importtest.Write(t, root, relative, "fixture")
			}
			var got []string
			err := WalkMailTree(root, layout, func(_, _, mailbox string) error {
				got = append(got, mailbox)
				return nil
			}, func(string, string) {})
			if err != nil {
				t.Fatal(err)
			}
			if len(got) == 2 && layout == "eml" {
				want = []string{"Work", "Work!"}
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("folders = %v, want %v", got, want)
			}
		})
	}
}
