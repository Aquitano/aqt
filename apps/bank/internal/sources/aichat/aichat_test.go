package aichat

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/aquitano/aqt/apps/bank/internal/importer/importtest"
	"github.com/aquitano/aqt/apps/bank/internal/ingest"
)

func TestParseChatGPTConversation(t *testing.T) {
	raw := `{
	  "title": "Postgres advice",
	  "conversation_id": "conv-1",
	  "mapping": {
	    "root": {"message": null},
	    "n1": {"message": {"id": "msg-1", "author": {"role": "system"}, "create_time": null,
	           "content": {"content_type": "text", "parts": [""]}}},
	    "n2": {"message": {"id": "msg-2", "author": {"role": "user"}, "create_time": 1715629680.5,
	           "content": {"content_type": "text", "parts": ["how do I tune postgres?"]}}},
	    "n3": {"message": {"id": "msg-3", "author": {"role": "assistant"}, "create_time": 1715629690.1,
	           "content": {"content_type": "text", "parts": ["Start with shared_buffers.", "Then work_mem."]}}},
	    "n4": {"message": {"id": "msg-4", "author": {"role": "assistant"}, "create_time": 1715629700.0,
	           "content": {"content_type": "multimodal_text", "parts": [{"asset_pointer": "file-x"}, "and an image above"]}}}
	  }
	}`
	var c cgptConversation
	if err := unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	msgs := parseChatGPTConversation(c, chatGPTAssets{})
	if len(msgs) != 3 {
		t.Fatalf("got %d messages, want 3 (system skipped): %+v", len(msgs), msgs)
	}
	if msgs[0].ExternalID != "msg-2" || msgs[0].Sender != "user" || msgs[0].ThreadID != "conv-1" || msgs[0].Subject != "Postgres advice" {
		t.Errorf("first = %+v", msgs[0])
	}
	if !strings.Contains(msgs[1].Body, "shared_buffers") || !strings.Contains(msgs[1].Body, "work_mem") {
		t.Errorf("multi-part body = %q", msgs[1].Body)
	}
	if msgs[2].Body != "and an image above" {
		t.Errorf("multimodal non-string part not skipped: %q", msgs[2].Body)
	}
	if msgs[0].SentAt.Unix() != 1715629680 || msgs[0].SentAt.Nanosecond() == 0 {
		t.Errorf("sent_at = %v, want the fractional second kept", msgs[0].SentAt)
	}
}

// A user question and its answer routinely share a whole second; the fraction
// must order them, and an exact tie must not depend on map iteration order.
func TestParseChatGPTConversationSubSecondOrder(t *testing.T) {
	raw := `{
	  "title": "Quick one",
	  "conversation_id": "conv-1",
	  "mapping": {
	    "n1": {"message": {"id": "msg-b", "author": {"role": "assistant"}, "create_time": 1715629680.75,
	           "content": {"content_type": "text", "parts": ["answer"]}}},
	    "n2": {"message": {"id": "msg-a", "author": {"role": "user"}, "create_time": 1715629680.25,
	           "content": {"content_type": "text", "parts": ["question"]}}},
	    "n3": {"message": {"id": "msg-c", "author": {"role": "user"}, "create_time": 1715629680.75,
	           "content": {"content_type": "text", "parts": ["follow-up at the same instant"]}}}
	  }
	}`
	var c cgptConversation
	if err := unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	for range 20 { // map iteration order varies per run
		msgs := parseChatGPTConversation(c, chatGPTAssets{})
		if got := msgs[0].ExternalID + "," + msgs[1].ExternalID + "," + msgs[2].ExternalID; got != "msg-a,msg-b,msg-c" {
			t.Fatalf("order = %s, want msg-a,msg-b,msg-c", got)
		}
	}
}

func TestParseChatGPTVoiceConversation(t *testing.T) {
	raw := `{
	  "title": "Vocabulary drills",
	  "mapping": {
	    "n1": {"message": {"id": "msg-1", "author": {"role": "user"}, "create_time": 1715629680.0,
	           "content": {"content_type": "multimodal_text", "parts": [
	             {"content_type": "audio_transcription", "direction": "in", "text": "how do I learn vocabulary?"},
	             {"content_type": "audio_transcription", "direction": "in", "text": "   "},
	             {"content_type": "image_asset_pointer", "asset_pointer": "file-y", "text": "not a transcript"},
	             {"content_type": "audio_asset_pointer", "asset_pointer": "file-service://wav-1"}]}}},
	    "n2": {"message": {"id": "msg-2", "author": {"role": "assistant"}, "create_time": 1715629690.0,
	           "content": {"content_type": "multimodal_text", "parts": [
	             {"content_type": "audio_asset_pointer", "asset_pointer": "file-service://wav-2"}]}}}
	  }
	}`
	var c cgptConversation
	if err := unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	msgs := parseChatGPTConversation(c, chatGPTAssets{})
	if len(msgs) != 1 {
		t.Fatalf("got %d messages, want the transcribed one only: %+v", len(msgs), msgs)
	}
	if msgs[0].Body != "how do I learn vocabulary?" {
		t.Errorf("body = %q (only the transcription part carries text)", msgs[0].Body)
	}
}

func TestParseChatGPTAssets(t *testing.T) {
	raw := `{
	  "title": "Screenshots",
	  "conversation_id": "conv-2",
	  "mapping": {
	    "n1": {"message": {"id": "msg-1", "author": {"role": "user"}, "create_time": 1715629680.0,
	           "content": {"content_type": "multimodal_text", "parts": [
	             {"content_type": "image_asset_pointer", "asset_pointer": "file-service://file-Abc123", "size_bytes": 10},
	             "what is this?"]},
	           "metadata": {"attachments": [{"id": "file-Abc123", "name": "screen.png", "mime_type": "image/png"},
	                                        {"id": "file-Doc9", "name": "file-Doc9", "mimeType": "application/pdf"}]}}},
	    "n2": {"message": {"id": "msg-2", "author": {"role": "assistant"}, "create_time": 1715629690.0,
	           "content": {"content_type": "multimodal_text", "parts": [
	             {"content_type": "audio_asset_pointer", "metadata": null,
	              "audio_asset_pointer": {"asset_pointer": "sediment://file_00ff01", "content_type": "audio_asset_pointer"}}]}}},
	    "n3": {"message": {"id": "msg-3", "author": {"role": "user"}, "create_time": 1715629700.0,
	           "content": {"content_type": "multimodal_text", "parts": [
	             {"asset_pointer": "file-service://../../etc/passwd"}]}}}
	  }
	}`
	var c cgptConversation
	if err := unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	msgs := parseChatGPTConversation(c, chatGPTAssets{})
	// n3's only pointer is a traversal attempt, so with its reference refused
	// the message holds nothing and is dropped.
	if len(msgs) != 2 {
		t.Fatalf("got %d messages, want 2 (asset-only kept, traversal-only dropped): %+v", len(msgs), msgs)
	}
	if len(msgs[0].Parts) != 2 {
		t.Fatalf("first message parts = %+v, want image (deduped with its pointer) + upload", msgs[0].Parts)
	}
	if img := msgs[0].Parts[0]; img.Filename != "screen.png" || img.MimeType != "image/png" {
		t.Errorf("image = %+v", img)
	}
	if doc := msgs[0].Parts[1]; doc.Filename != "file-Doc9" || doc.MimeType != "application/pdf" {
		t.Errorf("upload = %+v (mimeType spelling not read)", doc)
	}
	if len(msgs[1].Parts) != 1 || msgs[1].Parts[0].Filename != "file_00ff01" {
		t.Errorf("nested audio pointer = %+v", msgs[1].Parts)
	}
	if msgs[1].Body != "" {
		t.Errorf("audio-only body = %q", msgs[1].Body)
	}
}

func TestAssetID(t *testing.T) {
	cases := map[string]string{
		"file-service://file-Abc123":     "file-Abc123",
		"sediment://file_00ff01":         "file_00ff01",
		"file-service://../etc/passwd":   "",
		"file-service://file-a/../../b":  "",
		"file-Abc123":                    "",
		"sediment://":                    "",
		"file-service://file_0f.dat":     "",
		"https://example.com/file-Abc12": "",
	}
	for in, want := range cases {
		if got := assetID(in); got != want {
			t.Errorf("assetID(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestParseClaudeConversation(t *testing.T) {
	raw := `{
	  "uuid": "c-1", "name": "Bank schema design",
	  "chat_messages": [
	    {"uuid": "m-1", "sender": "human", "created_at": "2024-05-13T21:08:00.123456+00:00",
	     "text": "", "content": [{"type": "text", "text": "one datastore or two?"}]},
	    {"uuid": "m-2", "sender": "assistant", "created_at": "2024-05-13T21:08:30Z",
	     "text": "One. ParadeDB gives BM25 in Postgres.", "content": []}
	  ]
	}`
	var c claudeConversation
	if err := unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	msgs := parseClaudeConversation(c)
	if len(msgs) != 2 {
		t.Fatalf("got %d messages: %+v", len(msgs), msgs)
	}
	if msgs[0].Sender != "user" || msgs[0].Body != "one datastore or two?" {
		t.Errorf("human message = %+v", msgs[0])
	}
	if msgs[0].SentAt.Year() != 2024 || msgs[1].ThreadID != "c-1" || msgs[1].Subject != "Bank schema design" {
		t.Errorf("msgs = %+v", msgs)
	}
}

// A conversation whose messages carry no text must parse to nothing, so it is
// reported as skipped instead of stored with empty bodies.
func TestParseClaudeConversationWithoutText(t *testing.T) {
	raw := `{
	  "uuid": "c-2", "name": "Screenshots only",
	  "chat_messages": [
	    {"uuid": "m-1", "sender": "human", "created_at": "2024-05-13T21:08:00Z",
	     "text": "  ", "content": [{"type": "image", "text": ""}]},
	    {"uuid": "m-2", "sender": "assistant", "created_at": "2024-05-13T21:08:30Z",
	     "text": "", "content": []}
	  ]
	}`
	var c claudeConversation
	if err := unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	if msgs := parseClaudeConversation(c); len(msgs) != 0 {
		t.Errorf("got %d messages, want none: %+v", len(msgs), msgs)
	}
}

// Titles repeat — a ChatGPT export holds dozens of "New chat" — so two
// conversations sharing one must still be two threads.
func TestSameTitleConversationsStayApart(t *testing.T) {
	chatgpt := func(id string) []ingest.Message {
		var c cgptConversation
		if err := unmarshal(`{"title": "New chat", "conversation_id": "`+id+`", "mapping": {
		  "n1": {"message": {"id": "`+id+`-m", "author": {"role": "user"}, "create_time": 1715629680.0,
		         "content": {"content_type": "text", "parts": ["hi"]}}}}}`, &c); err != nil {
			t.Fatal(err)
		}
		return parseChatGPTConversation(c, chatGPTAssets{})
	}
	claude := func(uuid string) []ingest.Message {
		var c claudeConversation
		if err := unmarshal(`{"uuid": "`+uuid+`", "name": "New chat", "chat_messages": [
		  {"uuid": "`+uuid+`-m", "sender": "human", "created_at": "2024-05-13T21:08:00Z", "text": "hi"}]}`, &c); err != nil {
			t.Fatal(err)
		}
		return parseClaudeConversation(c)
	}
	for _, tc := range []struct {
		source string
		parse  func(string) []ingest.Message
		ids    [2]string
	}{
		{"chatgpt", chatgpt, [2]string{"conv-1", "conv-2"}},
		{"claude", claude, [2]string{"c-1", "c-2"}},
	} {
		t.Run(tc.source, func(t *testing.T) {
			first, second := tc.parse(tc.ids[0]), tc.parse(tc.ids[1])
			if len(first) != 1 || len(second) != 1 {
				t.Fatalf("got %d and %d messages, want one each", len(first), len(second))
			}
			if first[0].ThreadID != tc.ids[0] || second[0].ThreadID != tc.ids[1] {
				t.Errorf("threads = %q and %q, want the conversation ids", first[0].ThreadID, second[0].ThreadID)
			}
			if first[0].Subject != "New chat" || second[0].Subject != "New chat" {
				t.Errorf("subjects = %q and %q, want the shared title", first[0].Subject, second[0].Subject)
			}
		})
	}
}

func unmarshal(s string, v any) error {
	return json.Unmarshal([]byte(s), v)
}

// conversation is a ChatGPT conversation with one user message.
func conversation(id string) string {
	return `{"title":"` + id + `","conversation_id":"` + id + `","mapping":{"n":{"message":{"id":"` + id + `-m","author":{"role":"user"},"create_time":1715629680.0,"content":{"content_type":"text","parts":["hi"]}}}}}`
}

// The files of a sharded export: two conversation shards plus the neighbour a
// loose conversations*.json glob would wrongly pick up.
var shardedExport = map[string]string{
	"conversations-000.json":             "[" + conversation("c-1") + "]",
	"conversations-001.json":             "[" + conversation("c-2") + "," + conversation("c-3") + "]",
	"conversation_asset_file_names.json": `{"file-x.dat":"image.png"}`,
	"user.json":                          `{"id":"u-1"}`,
}

func TestChatGPTShardedExport(t *testing.T) {
	got, err := importtest.Parse(ChatGPT{}, importtest.Zip(t, t.TempDir(), "export.zip", shardedExport), Options{})
	if err != nil {
		t.Fatal(err)
	}
	var threads []string
	for _, m := range got.Messages {
		threads = append(threads, m.ThreadID)
	}
	if !slices.Equal(threads, []string{"c-1", "c-2", "c-3"}) || len(got.Issues) != 0 {
		t.Fatalf("threads = %s, issues = %+v, want the shards read in shard order", threads, got.Issues)
	}
	if got.Messages[1].Locator != "conversations-001.json: conversation c-2" {
		t.Errorf("locator = %q", got.Messages[1].Locator)
	}
}

func TestChatGPTMissingShardIsIncomplete(t *testing.T) {
	got, err := importtest.Parse(ChatGPT{}, importtest.Zip(t, t.TempDir(), "export.zip", map[string]string{
		"conversations-000.json": "[" + conversation("c-1") + "]",
		"conversations-002.json": "[" + conversation("c-3") + "]",
	}), Options{})
	if err != nil || len(got.Messages) != 2 || len(got.Issues) != 1 || got.Issues[0].Kind != ingest.Incomplete {
		t.Errorf("got %+v, %v; want both conversations and the missing shard", got, err)
	}
}

func TestChatGPTWithoutConversations(t *testing.T) {
	path := importtest.Zip(t, t.TempDir(), "export.zip", map[string]string{"user.json": `{"id":"u-1"}`, "conversation_asset_file_names.json": `{}`})
	if _, err := importtest.Parse(ChatGPT{}, path, Options{}); err == nil {
		t.Error("want an error for an export holding no conversations")
	}
}

func TestConversationFiles(t *testing.T) {
	for _, tc := range []struct {
		name  string
		files []string
		lost  []int
	}{
		// Unpadded: conversations-10.json sorts first as a string.
		{"by number", []string{"conversations-9.json", "conversations-10.json"}, nil},
		{"several holes", []string{"conversations-000.json", "conversations-003.json", "conversations-005.json"}, []int{1, 2, 4}},
		// An export that numbers from 1 is complete, not missing a zeroth.
		{"starting late", []string{"conversations-007.json", "conversations-008.json"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			export := fstest.MapFS{}
			for _, name := range tc.files {
				export[name] = &fstest.MapFile{Data: []byte(`[]`)}
			}
			names, missing, err := conversationFiles(export)
			if err != nil || !slices.Equal(names, tc.files) || !slices.Equal(missing, tc.lost) {
				t.Errorf("got %v missing %v, %v", names, missing, err)
			}
		})
	}
}
