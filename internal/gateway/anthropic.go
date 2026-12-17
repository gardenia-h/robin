package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/vilk/robin2api/internal/engine"
	"github.com/vilk/robin2api/internal/media"
	"github.com/vilk/robin2api/internal/toolproto"
	"github.com/vilk/robin2api/internal/trafficlog"
	"github.com/vilk/robin2api/internal/translator"
)

// handleAnthropicMessages implements POST /v1/messages (Anthropic Messages API),
// supporting Claude Code and Anthropic SDK clients with streaming SSE, non-streaming JSON,
// thinking config, multimodal images, and bidirectional tool_use / tool_result translation.
func (s *Server) handleAnthropicMessages(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAnthropicError(w, http.StatusMethodNotAllowed, "invalid_request_error", "POST required")
		return
	}
	keyRec, ok := s.authenticateBearer(r)
	if !ok {
		writeAnthropicError(w, http.StatusUnauthorized, "authentication_error", "missing or invalid API key")
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, maxRawRequestBody+1))
	if err != nil {
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", "failed to read request body")
		return
	}
	if len(rawBody) > maxRawRequestBody {
		writeAnthropicError(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "request exceeds context window limit")
		return
	}

	maxImages := s.Engine.Store.Settings().MaxRequestImages
	if maxImages == 0 {
		maxImages = media.MaxImagesHardLimit
	}
	parsed, err := translator.ParseAnthropicRequest(rawBody, maxImages)
	if err != nil {
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", err.Error())
		return
	}
	spec, suffixEffort, validModel, disabledModel := s.resolveRequestedModel(parsed.Model)
	if disabledModel {
		writeAnthropicError(w, http.StatusForbidden, "invalid_request_error", "model is disabled in gateway rules: "+parsed.Model)
		return
	}
	if !validModel {
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", "unsupported model: "+parsed.Model)
		return
	}
	thinkLvl, err := s.resolveEffectiveThinking(spec, suffixEffort, parsed.ExplicitThinkingLevel, parsed.ReasoningEffort)
	if err != nil {
		writeAnthropicTurnError(w, err)
		return
	}
	policy, err := toolproto.CompilePolicy(parsed.Tools, parsed.ToolChoice)
	if err != nil {
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", err.Error())
		return
	}
	sysPrompt, fullPrompt, err := assembleTurnPrompt(parsed.Messages, policy, nil)
	if err != nil {
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", err.Error())
		return
	}

	s.logInfo("Anthropic", "POST /v1/messages model=%s stream=%v tools=%d key=%s", spec.ID, parsed.Stream, len(parsed.Tools), keyRec.Name)

	turnReq := engine.TurnRequest{
		OwnerID:       keyRec.ID,
		Partition:     "anthropic",
		SessionHint:   firstSessionHint(r, parsed.SessionUser),
		Model:         spec.ID,
		ThinkingLevel: thinkLvl,
		Messages:      parsed.Messages,
		SystemPrompt:  sysPrompt,
		FullPrompt:    fullPrompt,
		Images:        parsed.Images,
		Policy:        policy,
		RawBodyBytes:  int64(len(rawBody)),
	}

	msgID := "msg_" + randHex(12)
	reqStart := time.Now()
	fp := trafficlog.ComputeFingerprint(spec.ID, parsed.Messages)
	var reqLogID string
	if s.Traffic != nil {
		if sum, lerr := s.Traffic.AppendRequest(trafficlog.RequestRecord{
			Endpoint:    r.URL.Path,
			Method:      r.Method,
			Owner:       keyRec.Name,
			Model:       spec.ID,
			Stream:      parsed.Stream,
			Fingerprint: fp,
			Preview:     lastUserPreview(parsed.Messages),
			Body:        string(rawBody),
		}); lerr == nil {
			reqLogID = sum.ID
		}
		if replayRec, replaySrc := s.Traffic.ConsumeReplay(fp); replayRec != nil {
			s.logInfo("Replay", "Anthropic 命中本地缓存响应 source=%s id=%s model=%s (未请求 Gemini)", replaySrc, replayRec.ID, spec.ID)
			w.Header().Set("X-Robin-Local-Replay", replaySrc)
			if !parsed.Stream {
				payload := translator.BuildAnthropicMessage(msgID, spec.ID, replayRec.Text, replayRec.ToolCalls, replayRec.PromptTokens, replayRec.CompletionTokens, replayRec.CachedTokens)
				writeJSON(w, http.StatusOK, payload)
				return
			}
			sk := newStreamKeepalive(w, "event: ping\ndata: {\"type\":\"ping\"}\n\n")
			defer sk.Stop()
			sw := translator.NewAnthropicStreamWriter(msgID, spec.ID)
			estInput := (len(fullPrompt) + 3) / 4
			for _, frame := range sw.EmitStart(estInput) {
				_ = sk.WriteChunk(frame)
			}
			if replayRec.Text != "" {
				for _, frame := range sw.EmitTextDelta(replayRec.Text, estInput) {
					_ = sk.WriteChunk(frame)
				}
			}
			for _, frame := range sw.EmitFinish(replayRec.ToolCalls, replayRec.PromptTokens, replayRec.CompletionTokens, replayRec.CachedTokens) {
				_ = sk.WriteChunk(frame)
			}
			return
		}
	}

	if eligErr := s.Engine.CheckModelEligibility(spec.ID); eligErr != nil {
		writeAnthropicTurnError(w, eligErr)
		return
	}

	turnCtx, turnCancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer turnCancel()

	if !parsed.Stream {
		kw, stopKA := newNonstreamKeepalive(w)
		defer stopKA()

		res, err := s.Engine.ExecuteTurn(turnCtx, turnReq)
		if err != nil {
			stopKA()
			if s.Traffic != nil {
				_, _ = s.Traffic.AppendResponse(trafficlog.ResponseRecord{
					RequestID: reqLogID, Endpoint: r.URL.Path, Owner: keyRec.Name, Model: spec.ID,
					Stream: false, Fingerprint: fp, DurationMs: time.Since(reqStart).Milliseconds(),
					ClientDisconnected: r.Context().Err() != nil, Error: err.Error(),
				})
			}
			s.logWarn("Anthropic", "non-stream failed model=%s dur=%dms keepalive=%v err=%v", spec.ID, time.Since(reqStart).Milliseconds(), kw.Committed(), err)
			writeAnthropicTurnError(kw, err)
			return
		}
		stopKA()
		if s.Traffic != nil {
			_, _ = s.Traffic.AppendResponse(trafficlog.ResponseRecord{
				RequestID: reqLogID, Endpoint: r.URL.Path, Owner: keyRec.Name, Model: res.Model,
				Stream: false, Fingerprint: fp, Text: res.Text, ToolCalls: res.ToolCalls,
				FinishReason: res.FinishReason, PromptTokens: res.PromptTokens, CompletionTokens: res.CompletionTokens,
				CachedTokens: res.CachedTokens, DurationMs: time.Since(reqStart).Milliseconds(),
				ClientDisconnected: r.Context().Err() != nil,
			})
		}
		if !kw.Committed() {
			kw.Header().Set("X-Robin-Prefix-Cache", res.PrefixCacheState)
			kw.Header().Set("X-Robin-Queue-Wait-Ms", strconv.FormatInt(res.QueueWaitMs, 10))
		}
		s.recordTurnUsage("anthropic", res)
		s.logInfo("Anthropic", "non-stream ok model=%s think=%d thoughts=%dB dur=%dms finish=%s calls=%d keepalive=%v", res.Model, res.EffectiveThinkingLevel, res.ThoughtBytes, time.Since(reqStart).Milliseconds(), res.FinishReason, len(res.ToolCalls), kw.Committed())
		payload := translator.BuildAnthropicMessage(msgID, res.Model, res.Text, res.ToolCalls, res.PromptTokens, res.CompletionTokens, res.CachedTokens)
		writeJSON(kw, http.StatusOK, payload)
		return
	}

	// Streaming SSE path with Anthropic ping keepalive
	sk := newStreamKeepalive(w, "event: ping\ndata: {\"type\":\"ping\"}\n\n")
	defer sk.Stop()
	sw := translator.NewAnthropicStreamWriter(msgID, spec.ID)
	started := false
	estInput := (len(fullPrompt) + 3) / 4
	var clientWriteErr error
	var streamedText strings.Builder

	ensureStart := func() error {
		if started {
			return nil
		}
		started = true
		for _, frame := range sw.EmitStart(estInput) {
			if err := sk.WriteChunk(frame); err != nil {
				return err
			}
		}
		return nil
	}

	turnReq.OnTextDelta = func(delta string) error {
		if delta == "" {
			return nil
		}
		streamedText.WriteString(delta)
		if clientWriteErr != nil {
			return nil
		}
		if err := ensureStart(); err != nil {
			clientWriteErr = err
			return nil
		}
		for _, frame := range sw.EmitTextDelta(delta, estInput) {
			if err := sk.WriteChunk(frame); err != nil {
				clientWriteErr = err
				return nil
			}
		}
		return nil
	}

	res, err := s.Engine.ExecuteTurn(turnCtx, turnReq)
	if err != nil {
		sk.Stop()
		if s.Traffic != nil {
			_, _ = s.Traffic.AppendResponse(trafficlog.ResponseRecord{
				RequestID: reqLogID, Endpoint: r.URL.Path, Owner: keyRec.Name, Model: spec.ID,
				Stream: true, Fingerprint: fp, Text: streamedText.String(),
				DurationMs: time.Since(reqStart).Milliseconds(), ClientDisconnected: clientWriteErr != nil || r.Context().Err() != nil,
				Error: err.Error(),
			})
		}
		s.logWarn("Anthropic", "stream turn failed model=%s err=%v", spec.ID, err)
		if !sk.HeadersSent() {
			writeAnthropicTurnError(w, err)
			return
		}
		errPayload, _ := json.Marshal(map[string]any{
			"type":  "error",
			"error": map[string]any{"type": "api_error", "message": err.Error()},
		})
		_ = sk.WriteChunk([]byte("event: error\ndata: " + string(errPayload) + "\n\n"))
		return
	}

	sk.Stop()
	if s.Traffic != nil {
		_, _ = s.Traffic.AppendResponse(trafficlog.ResponseRecord{
			RequestID: reqLogID, Endpoint: r.URL.Path, Owner: keyRec.Name, Model: res.Model,
			Stream: true, Fingerprint: fp, Text: res.Text, ToolCalls: res.ToolCalls,
			FinishReason: res.FinishReason, PromptTokens: res.PromptTokens, CompletionTokens: res.CompletionTokens,
			CachedTokens: res.CachedTokens, DurationMs: time.Since(reqStart).Milliseconds(),
			ClientDisconnected: clientWriteErr != nil || r.Context().Err() != nil,
		})
	}
	s.recordTurnUsage("anthropic", res)
	if clientWriteErr != nil {
		return
	}
	_ = ensureStart()
	for _, frame := range sw.EmitFinish(res.ToolCalls, res.PromptTokens, res.CompletionTokens, res.CachedTokens) {
		_ = sk.WriteChunk(frame)
	}
}

func writeAnthropicError(w http.ResponseWriter, status int, errType, message string) {
	writeJSON(w, status, map[string]any{
		"type": "error",
		"error": map[string]any{
			"type":    errType,
			"message": message,
		},
	})
}

func writeAnthropicTurnError(w http.ResponseWriter, err error) {
	var te *engine.TurnError
	if errors.As(err, &te) {
		if te.RetryAfter > 0 {
			w.Header().Set("Retry-After", strconv.Itoa(te.RetryAfter))
		}
		et := "api_error"
		switch {
		case te.Status == 429:
			et = "rate_limit_error"
		case te.Status == 401 || te.Status == 403:
			et = "authentication_error"
		case te.Status >= 400 && te.Status < 500:
			et = "invalid_request_error"
		}
		writeAnthropicError(w, te.Status, et, te.Error())
		return
	}
	writeAnthropicError(w, http.StatusBadGateway, "api_error", err.Error())
}
