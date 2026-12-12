package trafficlog

import (
	"strings"
	"testing"

	"github.com/vilk/robin2api/internal/cache"
)

func TestTrafficLogSeparateStoresAndClear(t *testing.T) {
	st, err := Open(t.TempDir(), 64*1024)
	if err != nil {
		t.Fatal(err)
	}

	fp := ComputeFingerprint("gemini-neon", []cache.ChatMessage{{Role: "user", Content: "hello"}})
	reqSum, err := st.AppendRequest(RequestRecord{
		Endpoint:    "/v1/chat/completions",
		Method:      "POST",
		Owner:       "SillyTavern",
		Model:       "gemini-neon",
		Stream:      true,
		Fingerprint: fp,
		Preview:     "hello",
		Body:        `{"model":"gemini-neon","messages":[{"role":"user","content":"hello"}]}`,
	})
	if err != nil {
		t.Fatal(err)
	}
	respSum, err := st.AppendResponse(ResponseRecord{
		RequestID:   reqSum.ID,
		Endpoint:    "/v1/chat/completions",
		Owner:       "SillyTavern",
		Model:       "gemini-neon",
		Stream:      true,
		Fingerprint: fp,
		Text:        "Hi from Gemini!",
		DurationMs:  210,
	})
	if err != nil {
		t.Fatal(err)
	}

	if gotReq, err := st.GetRequest(reqSum.ID); err != nil || !strings.Contains(gotReq.Body, "hello") {
		t.Fatalf("unexpected GetRequest: %+v err=%v", gotReq, err)
	}
	if gotResp, err := st.GetResponse(respSum.ID); err != nil || gotResp.Text != "Hi from Gemini!" {
		t.Fatalf("unexpected GetResponse: %+v err=%v", gotResp, err)
	}

	// Clearing requests must NOT clear responses
	if err := st.ClearRequests(); err != nil {
		t.Fatal(err)
	}
	stats := st.Stats()
	if stats.RequestsCount != 0 || stats.RequestsBytes != 0 {
		t.Fatalf("expected requests cleared, got %+v", stats)
	}
	if stats.ResponsesCount != 1 || stats.ResponsesBytes == 0 {
		t.Fatalf("expected responses intact, got %+v", stats)
	}

	// Clearing responses clears responses
	if err := st.ClearResponses(); err != nil {
		t.Fatal(err)
	}
	stats = st.Stats()
	if stats.ResponsesCount != 0 || stats.ResponsesBytes != 0 {
		t.Fatalf("expected responses cleared, got %+v", stats)
	}
}

func TestTrafficLogEvictsOldestSegmentsAtCap(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir, 1024)
	if err != nil {
		t.Fatal(err)
	}
	st.SetSegmentBytes(300)

	for i := 0; i < 10; i++ {
		_, err := st.AppendResponse(ResponseRecord{
			Endpoint: "/v1/chat/completions",
			Model:    "gemini-neon",
			Text:     strings.Repeat("A", 220),
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	stats := st.Stats()
	if stats.ResponsesBytes > 1024 {
		t.Fatalf("expected responses bytes <= 1024 after eviction, got %d", stats.ResponsesBytes)
	}
}

func TestTrafficLogReplayModes(t *testing.T) {
	st, err := Open(t.TempDir(), DefaultMaxStoreBytes)
	if err != nil {
		t.Fatal(err)
	}
	fp := ComputeFingerprint("gemini-neon", []cache.ChatMessage{{Role: "user", Content: "story"}})

	r1, err := st.AppendResponse(ResponseRecord{
		Endpoint:           "/v1/chat/completions",
		Model:              "gemini-neon",
		Fingerprint:        fp,
		Text:               "Recovered chapter 1",
		ClientDisconnected: true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Auto-recover disconnect consumes once
	rec, src := st.ConsumeReplay(fp)
	if rec == nil || src != "disconnect_recover" || rec.Text != "Recovered chapter 1" {
		t.Fatalf("expected disconnect_recover, got rec=%v src=%s", rec, src)
	}
	if rec2, _ := st.ConsumeReplay(fp); rec2 != nil {
		t.Fatalf("expected disconnect_recover to be one-shot")
	}

	// 2. PinResponse consumes once regardless of fingerprint
	if _, err := st.PinResponse(r1.ID); err != nil {
		t.Fatal(err)
	}
	rec, src = st.ConsumeReplay("different-fp")
	if rec == nil || src != "pinned" || rec.Text != "Recovered chapter 1" {
		t.Fatalf("expected pinned replay, got rec=%v src=%s", rec, src)
	}

	// 3. ReplaySameRequest matches fingerprint repeatedly
	st.SetReplayOptions(true, true)
	rec, src = st.ConsumeReplay(fp)
	if rec == nil || src != "cache_match" || rec.Text != "Recovered chapter 1" {
		t.Fatalf("expected cache_match replay, got rec=%v src=%s", rec, src)
	}
}
