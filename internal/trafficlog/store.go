package trafficlog

import (
	"bufio"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/vilk/robin2api/internal/cache"
	"github.com/vilk/robin2api/internal/toolproto"
)

const (
	// DefaultMaxStoreBytes caps each log stream (requests and responses independently) at 2000 MB.
	DefaultMaxStoreBytes int64 = 2000 * 1024 * 1024
	// DefaultSegmentBytes rotates each JSONL segment file at 16 MB.
	DefaultSegmentBytes int64 = 16 * 1024 * 1024
	// DefaultIndexLimit keeps the most recent 500 summaries in RAM for fast UI listing.
	DefaultIndexLimit = 500
	maxBodyBytes      = 4 * 1024 * 1024
	recoverTTL        = 30 * time.Minute
)

// RequestRecord stores a persisted incoming API request payload.
type RequestRecord struct {
	ID          string `json:"id"`
	Time        string `json:"time"`
	Endpoint    string `json:"endpoint"`
	Method      string `json:"method"`
	Owner       string `json:"owner"`
	Model       string `json:"model"`
	Stream      bool   `json:"stream"`
	Fingerprint string `json:"fingerprint"`
	Preview     string `json:"preview"`
	Body        string `json:"body"`
	Bytes       int64  `json:"bytes"`
}

// ResponseRecord stores a persisted Gemini response payload for inspection and local replay.
type ResponseRecord struct {
	ID                 string                     `json:"id"`
	RequestID          string                     `json:"request_id,omitempty"`
	Time               string                     `json:"time"`
	Endpoint           string                     `json:"endpoint"`
	Owner              string                     `json:"owner"`
	Model              string                     `json:"model"`
	Stream             bool                       `json:"stream"`
	Fingerprint        string                     `json:"fingerprint"`
	Text               string                     `json:"text"`
	ToolCalls          []toolproto.ParsedToolCall `json:"tool_calls,omitempty"`
	FinishReason       string                     `json:"finish_reason,omitempty"`
	PromptTokens       int                        `json:"prompt_tokens,omitempty"`
	CompletionTokens   int                        `json:"completion_tokens,omitempty"`
	CachedTokens       int                        `json:"cached_tokens,omitempty"`
	DurationMs         int64                      `json:"duration_ms,omitempty"`
	ClientDisconnected bool                       `json:"client_disconnected,omitempty"`
	ReplayHit          bool                       `json:"replay_hit,omitempty"`
	Error              string                     `json:"error,omitempty"`
	Preview            string                     `json:"preview"`
	Bytes              int64                      `json:"bytes"`
}

// Summary is a lightweight metadata entry kept in memory for fast listing and O(1) disk lookup.
type Summary struct {
	ID                 string `json:"id"`
	RequestID          string `json:"request_id,omitempty"`
	Time               string `json:"time"`
	Endpoint           string `json:"endpoint"`
	Owner              string `json:"owner"`
	Model              string `json:"model"`
	Stream             bool   `json:"stream"`
	Fingerprint        string `json:"fingerprint"`
	Preview            string `json:"preview"`
	Bytes              int64  `json:"bytes"`
	DurationMs         int64  `json:"duration_ms,omitempty"`
	ClientDisconnected bool   `json:"client_disconnected,omitempty"`
	ReplayHit          bool   `json:"replay_hit,omitempty"`
	Error              string `json:"error,omitempty"`
	FinishReason       string `json:"finish_reason,omitempty"`

	segFile string
	offset  int64
	length  int64
}

// StoreStats reports independent disk usage and replay state for requests and responses.
type StoreStats struct {
	RequestsBytes         int64    `json:"requests_bytes"`
	RequestsMaxBytes      int64    `json:"requests_max_bytes"`
	RequestsCount         int      `json:"requests_count"`
	ResponsesBytes        int64    `json:"responses_bytes"`
	ResponsesMaxBytes     int64    `json:"responses_max_bytes"`
	ResponsesCount        int      `json:"responses_count"`
	Pinned                *Summary `json:"pinned,omitempty"`
	AutoRecoverDisconnect bool     `json:"auto_recover_disconnect"`
	ReplaySameRequest     bool     `json:"replay_same_request"`
	PendingRecoverCount   int      `json:"pending_recover_count"`
}

type segInfo struct {
	name string
	size int64
}

type streamBucket struct {
	dir        string
	maxBytes   int64
	segBytes   int64
	indexLimit int
	totalBytes int64
	segments   []segInfo
	activeSeg  string
	activeSize int64
	seq        uint64
	index      []Summary // chronological order (oldest -> newest)
	byID       map[string]Summary
}

type recoverItem struct {
	rec       ResponseRecord
	expiresAt time.Time
}

// Store manages separate segmented JSONL disk logs for requests and responses plus local cached replay.
type Store struct {
	mu                    sync.Mutex
	rootDir               string
	reqBucket             *streamBucket
	respBucket            *streamBucket
	pinnedNext            *ResponseRecord
	pinnedSummary         *Summary
	autoRecoverDisconnect bool
	replaySameRequest     bool
	autoRecoverByFP       map[string]recoverItem
}

// Open initializes a segmented traffic log store under rootDir, with each stream capped at maxStoreBytes.
func Open(rootDir string, maxStoreBytes int64) (*Store, error) {
	if maxStoreBytes <= 0 {
		maxStoreBytes = DefaultMaxStoreBytes
	}
	reqDir := filepath.Join(rootDir, "requests")
	respDir := filepath.Join(rootDir, "responses")
	if err := os.MkdirAll(reqDir, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(respDir, 0o755); err != nil {
		return nil, err
	}

	reqB, err := openBucket(reqDir, maxStoreBytes, DefaultSegmentBytes, DefaultIndexLimit, true)
	if err != nil {
		return nil, err
	}
	respB, err := openBucket(respDir, maxStoreBytes, DefaultSegmentBytes, DefaultIndexLimit, false)
	if err != nil {
		return nil, err
	}

	return &Store{
		rootDir:               rootDir,
		reqBucket:             reqB,
		respBucket:            respB,
		autoRecoverDisconnect: true,
		autoRecoverByFP:       make(map[string]recoverItem),
	}, nil
}

// SetSegmentBytes overrides the segment rotation threshold (used in tests).
func (s *Store) SetSegmentBytes(n int64) {
	if n <= 0 {
		return
	}
	s.mu.Lock()
	s.reqBucket.segBytes = n
	s.respBucket.segBytes = n
	s.mu.Unlock()
}

// ComputeFingerprint computes a deterministic SHA-256 hash for a normalized model + conversation.
func ComputeFingerprint(model string, msgs []cache.ChatMessage) string {
	h := sha256.New()
	h.Write([]byte(strings.TrimSpace(model)))
	h.Write([]byte{0})
	for _, m := range msgs {
		h.Write([]byte(strings.TrimSpace(m.Role)))
		h.Write([]byte{1})
		h.Write([]byte(strings.TrimSpace(m.Content)))
		h.Write([]byte{2})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func makePreview(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
	if s == "" {
		return ""
	}
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "..."
}

func randID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

// AppendRequest persists an incoming request record to the requests stream.
func (s *Store) AppendRequest(rec RequestRecord) (Summary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if rec.ID == "" {
		rec.ID = randID("req")
	}
	if rec.Time == "" {
		rec.Time = time.Now().Format("2006-01-02 15:04:05")
	}
	if len(rec.Body) > maxBodyBytes {
		rec.Body = rec.Body[:maxBodyBytes] + "\n...[truncated]"
	}
	if rec.Preview == "" {
		rec.Preview = makePreview(rec.Body, 120)
	} else {
		rec.Preview = makePreview(rec.Preview, 120)
	}
	rec.Bytes = int64(len(rec.Body))

	sum := Summary{
		ID:          rec.ID,
		Time:        rec.Time,
		Endpoint:    rec.Endpoint,
		Owner:       rec.Owner,
		Model:       rec.Model,
		Stream:      rec.Stream,
		Fingerprint: rec.Fingerprint,
		Preview:     rec.Preview,
		Bytes:       rec.Bytes,
	}
	line, err := json.Marshal(rec)
	if err != nil {
		return Summary{}, err
	}
	return s.reqBucket.appendLine(sum, line)
}

// AppendResponse persists a response record to the responses stream and caches disconnected completions.
func (s *Store) AppendResponse(rec ResponseRecord) (Summary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if rec.ID == "" {
		rec.ID = randID("resp")
	}
	if rec.Time == "" {
		rec.Time = time.Now().Format("2006-01-02 15:04:05")
	}
	if len(rec.Text) > maxBodyBytes {
		rec.Text = rec.Text[:maxBodyBytes] + "\n...[truncated]"
	}
	if rec.Preview == "" {
		if rec.Error != "" {
			rec.Preview = makePreview("ERROR: "+rec.Error, 120)
		} else {
			rec.Preview = makePreview(rec.Text, 120)
		}
	} else {
		rec.Preview = makePreview(rec.Preview, 120)
	}
	rec.Bytes = int64(len(rec.Text))

	sum := Summary{
		ID:                 rec.ID,
		RequestID:          rec.RequestID,
		Time:               rec.Time,
		Endpoint:           rec.Endpoint,
		Owner:              rec.Owner,
		Model:              rec.Model,
		Stream:             rec.Stream,
		Fingerprint:        rec.Fingerprint,
		Preview:            rec.Preview,
		Bytes:              rec.Bytes,
		DurationMs:         rec.DurationMs,
		ClientDisconnected: rec.ClientDisconnected,
		ReplayHit:          rec.ReplayHit,
		Error:              rec.Error,
		FinishReason:       rec.FinishReason,
	}
	line, err := json.Marshal(rec)
	if err != nil {
		return Summary{}, err
	}
	outSum, err := s.respBucket.appendLine(sum, line)
	if err != nil {
		return Summary{}, err
	}

	if s.autoRecoverDisconnect && rec.ClientDisconnected && rec.Error == "" && !rec.ReplayHit &&
		rec.Fingerprint != "" && (strings.TrimSpace(rec.Text) != "" || len(rec.ToolCalls) > 0) {
		s.pruneRecoverLocked(time.Now())
		s.autoRecoverByFP[rec.Fingerprint] = recoverItem{
			rec:       rec,
			expiresAt: time.Now().Add(recoverTTL),
		}
	}
	return outSum, nil
}

// ListRequests returns recent request summaries (newest first).
func (s *Store) ListRequests(limit int, q string) []Summary {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reqBucket.list(limit, q)
}

// ListResponses returns recent response summaries (newest first).
func (s *Store) ListResponses(limit int, q string) []Summary {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.respBucket.list(limit, q)
}

// GetRequest reads the full RequestRecord from disk by ID.
func (s *Store) GetRequest(id string) (*RequestRecord, error) {
	s.mu.Lock()
	sum, ok := s.reqBucket.byID[id]
	dir := s.reqBucket.dir
	s.mu.Unlock()
	if !ok {
		return nil, os.ErrNotExist
	}
	raw, err := readSegmentSlice(filepath.Join(dir, sum.segFile), sum.offset, sum.length)
	if err != nil {
		return nil, err
	}
	var rec RequestRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

// GetResponse reads the full ResponseRecord from disk by ID.
func (s *Store) GetResponse(id string) (*ResponseRecord, error) {
	s.mu.Lock()
	sum, ok := s.respBucket.byID[id]
	dir := s.respBucket.dir
	s.mu.Unlock()
	if !ok {
		return nil, os.ErrNotExist
	}
	return s.loadResponseLocked(dir, sum)
}

func (s *Store) loadResponseLocked(dir string, sum Summary) (*ResponseRecord, error) {
	raw, err := readSegmentSlice(filepath.Join(dir, sum.segFile), sum.offset, sum.length)
	if err != nil {
		return nil, err
	}
	var rec ResponseRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

// ClearRequests deletes all persisted request log segments independently.
func (s *Store) ClearRequests() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.reqBucket.clear()
}

// ClearResponses deletes all persisted response log segments and clears replay caches.
func (s *Store) ClearResponses() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pinnedNext = nil
	s.pinnedSummary = nil
	s.autoRecoverByFP = make(map[string]recoverItem)
	return s.respBucket.clear()
}

// PinResponse marks a specific response record to be returned on the next external request.
func (s *Store) PinResponse(id string) (*Summary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sum, ok := s.respBucket.byID[id]
	if !ok {
		return nil, os.ErrNotExist
	}
	rec, err := s.loadResponseLocked(s.respBucket.dir, sum)
	if err != nil {
		return nil, err
	}
	if rec.Error != "" || (strings.TrimSpace(rec.Text) == "" && len(rec.ToolCalls) == 0) {
		return nil, errors.New("selected response has no replayable content")
	}
	s.pinnedNext = rec
	cp := sum
	s.pinnedSummary = &cp
	return &cp, nil
}

// PinLatestResponse pins the most recent valid response for the next external request.
func (s *Store) PinLatestResponse() (*Summary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := len(s.respBucket.index) - 1; i >= 0; i-- {
		sum := s.respBucket.index[i]
		if sum.Error != "" || sum.ReplayHit || sum.Bytes == 0 {
			continue
		}
		rec, err := s.loadResponseLocked(s.respBucket.dir, sum)
		if err != nil {
			continue
		}
		if strings.TrimSpace(rec.Text) == "" && len(rec.ToolCalls) == 0 {
			continue
		}
		s.pinnedNext = rec
		cp := sum
		s.pinnedSummary = &cp
		return &cp, nil
	}
	return nil, errors.New("no cached response available to pin")
}

// ClearPinned unpins any pending one-shot cached response.
func (s *Store) ClearPinned() {
	s.mu.Lock()
	s.pinnedNext = nil
	s.pinnedSummary = nil
	s.mu.Unlock()
}

// SetReplayOptions updates local replay toggles.
func (s *Store) SetReplayOptions(autoRecoverDisconnect, replaySameRequest bool) {
	s.mu.Lock()
	s.autoRecoverDisconnect = autoRecoverDisconnect
	s.replaySameRequest = replaySameRequest
	s.mu.Unlock()
}

// Stats returns disk usage and replay status for both log streams.
func (s *Store) Stats() StoreStats {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneRecoverLocked(time.Now())
	var pinned *Summary
	if s.pinnedSummary != nil {
		cp := *s.pinnedSummary
		pinned = &cp
	}
	return StoreStats{
		RequestsBytes:         s.reqBucket.totalBytes,
		RequestsMaxBytes:      s.reqBucket.maxBytes,
		RequestsCount:         len(s.reqBucket.index),
		ResponsesBytes:        s.respBucket.totalBytes,
		ResponsesMaxBytes:     s.respBucket.maxBytes,
		ResponsesCount:        len(s.respBucket.index),
		Pinned:                pinned,
		AutoRecoverDisconnect: s.autoRecoverDisconnect,
		ReplaySameRequest:     s.replaySameRequest,
		PendingRecoverCount:   len(s.autoRecoverByFP),
	}
}

// ConsumeReplay checks pinned response, disconnect recovery, or same-request cache without calling Gemini.
func (s *Store) ConsumeReplay(fingerprint string) (*ResponseRecord, string) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.pinnedNext != nil {
		rec := s.pinnedNext
		s.pinnedNext = nil
		s.pinnedSummary = nil
		return rec, "pinned"
	}

	now := time.Now()
	s.pruneRecoverLocked(now)
	if s.autoRecoverDisconnect && fingerprint != "" {
		if item, ok := s.autoRecoverByFP[fingerprint]; ok && item.expiresAt.After(now) {
			delete(s.autoRecoverByFP, fingerprint)
			cp := item.rec
			return &cp, "disconnect_recover"
		}
	}

	if s.replaySameRequest && fingerprint != "" {
		for i := len(s.respBucket.index) - 1; i >= 0; i-- {
			sum := s.respBucket.index[i]
			if sum.Fingerprint != fingerprint || sum.Error != "" || sum.ReplayHit {
				continue
			}
			rec, err := s.loadResponseLocked(s.respBucket.dir, sum)
			if err == nil && (strings.TrimSpace(rec.Text) != "" || len(rec.ToolCalls) > 0) {
				return rec, "cache_match"
			}
		}
	}
	return nil, ""
}

func (s *Store) pruneRecoverLocked(now time.Time) {
	for k, v := range s.autoRecoverByFP {
		if !v.expiresAt.After(now) {
			delete(s.autoRecoverByFP, k)
		}
	}
}

// ---------------- segmented bucket helpers ----------------

func openBucket(dir string, maxBytes, segBytes int64, indexLimit int, isReq bool) (*streamBucket, error) {
	b := &streamBucket{
		dir:        dir,
		maxBytes:   maxBytes,
		segBytes:   segBytes,
		indexLimit: indexLimit,
		byID:       make(map[string]Summary),
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasPrefix(ent.Name(), "seg-") || !strings.HasSuffix(ent.Name(), ".jsonl") {
			continue
		}
		info, err := ent.Info()
		if err != nil {
			continue
		}
		names = append(names, ent.Name())
		b.segments = append(b.segments, segInfo{name: ent.Name(), size: info.Size()})
		b.totalBytes += info.Size()
	}
	sort.Slice(b.segments, func(i, j int) bool { return b.segments[i].name < b.segments[j].name })
	sort.Strings(names)

	if len(b.segments) > 0 {
		last := b.segments[len(b.segments)-1]
		b.activeSeg = last.name
		b.activeSize = last.size
	}

	// Hydrate recent summaries from newest segments up to indexLimit.
	var recent []Summary
	for i := len(b.segments) - 1; i >= 0 && len(recent) < indexLimit; i-- {
		seg := b.segments[i]
		items := scanSegmentSummaries(filepath.Join(dir, seg.name), seg.name, isReq)
		if len(items) > 0 {
			recent = append(items, recent...)
		}
	}
	if len(recent) > indexLimit {
		recent = recent[len(recent)-indexLimit:]
	}
	b.index = recent
	for _, it := range recent {
		b.byID[it.ID] = it
	}
	b.evictOldest()
	return b, nil
}

func scanSegmentSummaries(path, segName string, isReq bool) []Summary {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()

	var out []Summary
	r := bufio.NewReaderSize(f, 64*1024)
	var offset int64
	for {
		line, err := r.ReadBytes('\n')
		n := int64(len(line))
		if n > 0 {
			trimmed := strings.TrimSpace(string(line))
			if trimmed != "" {
				if isReq {
					var rec RequestRecord
					if json.Unmarshal([]byte(trimmed), &rec) == nil && rec.ID != "" {
						out = append(out, Summary{
							ID:          rec.ID,
							Time:        rec.Time,
							Endpoint:    rec.Endpoint,
							Owner:       rec.Owner,
							Model:       rec.Model,
							Stream:      rec.Stream,
							Fingerprint: rec.Fingerprint,
							Preview:     rec.Preview,
							Bytes:       rec.Bytes,
							segFile:     segName,
							offset:      offset,
							length:      n,
						})
					}
				} else {
					var rec ResponseRecord
					if json.Unmarshal([]byte(trimmed), &rec) == nil && rec.ID != "" {
						out = append(out, Summary{
							ID:                 rec.ID,
							RequestID:          rec.RequestID,
							Time:               rec.Time,
							Endpoint:           rec.Endpoint,
							Owner:              rec.Owner,
							Model:              rec.Model,
							Stream:             rec.Stream,
							Fingerprint:        rec.Fingerprint,
							Preview:            rec.Preview,
							Bytes:              rec.Bytes,
							DurationMs:         rec.DurationMs,
							ClientDisconnected: rec.ClientDisconnected,
							ReplayHit:          rec.ReplayHit,
							Error:              rec.Error,
							FinishReason:       rec.FinishReason,
							segFile:            segName,
							offset:             offset,
							length:             n,
						})
					}
				}
			}
			offset += n
		}
		if err != nil {
			break
		}
	}
	return out
}

func (b *streamBucket) appendLine(sum Summary, jsonLine []byte) (Summary, error) {
	if b.activeSeg == "" || b.activeSize >= b.segBytes {
		b.seq++
		b.activeSeg = fmt.Sprintf("seg-%016d-%04d.jsonl", time.Now().UnixNano(), b.seq%10000)
		b.activeSize = 0
		b.segments = append(b.segments, segInfo{name: b.activeSeg, size: 0})
	}

	segPath := filepath.Join(b.dir, b.activeSeg)
	f, err := os.OpenFile(segPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return Summary{}, err
	}
	payload := append(jsonLine, '\n')
	offset := b.activeSize
	written, werr := f.Write(payload)
	cerr := f.Close()
	if werr != nil {
		return Summary{}, werr
	}
	if cerr != nil {
		return Summary{}, cerr
	}

	wn := int64(written)
	b.activeSize += wn
	b.totalBytes += wn
	if len(b.segments) > 0 {
		b.segments[len(b.segments)-1].size = b.activeSize
	}

	sum.segFile = b.activeSeg
	sum.offset = offset
	sum.length = wn

	b.index = append(b.index, sum)
	b.byID[sum.ID] = sum
	for len(b.index) > b.indexLimit {
		old := b.index[0]
		b.index = b.index[1:]
		delete(b.byID, old.ID)
	}

	b.evictOldest()
	return sum, nil
}

func (b *streamBucket) evictOldest() {
	for b.totalBytes > b.maxBytes && len(b.segments) > 1 {
		old := b.segments[0]
		b.segments = b.segments[1:]
		_ = os.Remove(filepath.Join(b.dir, old.name))
		b.totalBytes -= old.size
		if b.totalBytes < 0 {
			b.totalBytes = 0
		}
		// Prune any index entries pointing to the deleted segment
		filtered := b.index[:0]
		for _, item := range b.index {
			if item.segFile == old.name {
				delete(b.byID, item.ID)
				continue
			}
			filtered = append(filtered, item)
		}
		b.index = filtered
	}
}

func (b *streamBucket) list(limit int, q string) []Summary {
	if limit <= 0 {
		limit = 60
	}
	kw := strings.ToLower(strings.TrimSpace(q))
	out := make([]Summary, 0, min(limit, len(b.index)))
	for i := len(b.index) - 1; i >= 0 && len(out) < limit; i-- {
		it := b.index[i]
		if kw != "" {
			hay := strings.ToLower(it.Model + " " + it.Endpoint + " " + it.Preview + " " + it.ID + " " + it.Owner)
			if !strings.Contains(hay, kw) {
				continue
			}
		}
		out = append(out, it)
	}
	return out
}

func (b *streamBucket) clear() error {
	for _, seg := range b.segments {
		_ = os.Remove(filepath.Join(b.dir, seg.name))
	}
	b.segments = nil
	b.activeSeg = ""
	b.activeSize = 0
	b.totalBytes = 0
	b.index = nil
	b.byID = make(map[string]Summary)
	return nil
}

func readSegmentSlice(path string, offset, length int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return nil, err
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(f, buf); err != nil {
		return nil, err
	}
	return buf, nil
}
