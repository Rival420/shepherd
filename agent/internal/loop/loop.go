// Package loop implements the check-in cycle —
// docs-shepherd/01-Architecture/Agent.md and Communication-Protocol.md.
//
// loop every poll_interval (jittered ±10%):
//   results ← spool
//   POST /api/v1/checkin
//   run received jobs, spool results
//   if any job had report_now: check in again immediately
//
// On failure: exponential backoff up to 10 min, forever. Results keep spooling.
package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"time"

	"shepherd/agent/internal/config"
	"shepherd/agent/internal/generated"
	"shepherd/agent/internal/jobs"
	"shepherd/agent/internal/spool"
)

const (
	maxBackoff     = 10 * time.Minute
	requestTimeout = 30 * time.Second
)

type Loop struct {
	cfg      *config.Config
	registry *jobs.Registry
	spool    *spool.Spool
	client   *http.Client
	version  string

	pollInterval time.Duration
	backoff      time.Duration
}

func New(cfg *config.Config, registry *jobs.Registry, sp *spool.Spool, agentVersion string) *Loop {
	return &Loop{
		cfg:          cfg,
		registry:     registry,
		spool:        sp,
		client:       &http.Client{Timeout: requestTimeout},
		version:      agentVersion,
		pollInterval: time.Duration(cfg.PollIntervalS) * time.Second,
	}
}

// Run blocks until ctx is cancelled.
func (l *Loop) Run(ctx context.Context) {
	slog.Info("agent starting", "server", l.cfg.ServerURL, "agent_id", l.cfg.AgentID, "version", l.version)
	for {
		reportNow := l.cycle(ctx)
		if ctx.Err() != nil {
			return
		}
		if reportNow {
			continue // deliver fresh results immediately
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(l.nextDelay()):
		}
	}
}

// cycle performs one check-in and runs any received jobs.
// Returns true if a completed job requested immediate reporting.
func (l *Loop) cycle(ctx context.Context) bool {
	results, _ := l.spool.Load()

	resp, err := l.checkin(ctx, results)
	if err != nil {
		l.bumpBackoff()
		slog.Warn("check-in failed", "error", err, "retry_in", l.backoff)
		return false
	}
	l.backoff = 0

	if err := l.spool.Clear(len(results)); err != nil {
		slog.Error("spool clear failed", "error", err)
	}
	if resp.PollIntervalS > 0 {
		l.pollInterval = time.Duration(resp.PollIntervalS) * time.Second
	}

	reportNow := false
	for _, spec := range resp.Jobs {
		slog.Info("running job", "id", spec.ID, "type", spec.Type, "timeout_s", spec.TimeoutS)
		result := l.registry.Run(ctx, spec)
		if err := l.spool.Append(result); err != nil {
			slog.Error("spool append failed", "job", spec.ID, "error", err)
		}
		if spec.ReportNow {
			reportNow = true
		}
	}
	return reportNow && ctx.Err() == nil
}

func (l *Loop) checkin(ctx context.Context, results []generated.JobResult) (*generated.CheckinResponse, error) {
	if results == nil {
		results = []generated.JobResult{}
	}
	body, err := json.Marshal(generated.CheckinRequest{
		Agent:   jobs.Host(l.version),
		Results: results,
	})
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, l.cfg.ServerURL+"/api/v1/checkin", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+l.cfg.AgentToken)
	req.Header.Set("X-Shepherd-Agent-Id", l.cfg.AgentID)

	res, err := l.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()

	switch {
	case res.StatusCode == http.StatusOK:
		var out generated.CheckinResponse
		if err := json.NewDecoder(io.LimitReader(res.Body, 4<<20)).Decode(&out); err != nil {
			return nil, fmt.Errorf("decode response: %w", err)
		}
		return &out, nil
	case res.StatusCode == http.StatusUnauthorized:
		// Token may be re-issued server-side; keep retrying with backoff.
		return nil, fmt.Errorf("unauthorized (token revoked or invalid) — check enrollment")
	default:
		return nil, fmt.Errorf("server returned %s", res.Status)
	}
}

// nextDelay is the poll interval with ±10% jitter, or the backoff when failing.
func (l *Loop) nextDelay() time.Duration {
	base := l.pollInterval
	if l.backoff > 0 {
		base = l.backoff
	}
	jitter := 0.9 + rand.Float64()*0.2
	return time.Duration(float64(base) * jitter)
}

func (l *Loop) bumpBackoff() {
	switch {
	case l.backoff == 0:
		l.backoff = l.pollInterval
	case l.backoff*2 > maxBackoff:
		l.backoff = maxBackoff
	default:
		l.backoff *= 2
	}
}
