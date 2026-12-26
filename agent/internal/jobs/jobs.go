// Package jobs is the agent's compiled-in job catalog. The agent refuses
// anything not registered here — docs-shepherd/01-Architecture/Agent.md.
package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"time"

	"shepherd/agent/internal/generated"
)

// Handler executes one job. The returned value is marshaled into the
// result envelope's payload.
type Handler func(ctx context.Context, params json.RawMessage) (any, error)

// ErrUnsupported marks a job the agent cannot run on this host (missing
// capability, e.g. no Docker socket). Reported as status "unsupported" so the
// server stops scheduling it — docs-shepherd/02-Features/Job-System.md.
var ErrUnsupported = errors.New("unsupported on this host")

type Registry struct {
	version  string
	handlers map[string]Handler
	prev     metricsState // delta state for metrics.collect (loop is single-threaded)
}

func NewRegistry(agentVersion string) *Registry {
	r := &Registry{version: agentVersion, handlers: map[string]Handler{}}
	r.handlers["agent.ping"] = r.ping
	r.handlers["agent.info"] = r.info
	r.handlers["metrics.collect"] = r.metrics
	r.handlers["docker.inspect"] = r.dockerInspect
	r.handlers["docker.restart"] = r.dockerRestart
	r.handlers["updates.check"] = r.updatesCheck
	r.handlers["updates.apply"] = r.updatesApply
	r.handlers["cve.check"] = r.cveCheck
	r.handlers["docker.logs"] = r.dockerLogs
	r.handlers["docker.checkupdates"] = r.dockerCheckUpdates
	r.handlers["docker.update"] = r.dockerUpdate
	r.handlers["system.reboot"] = r.systemReboot
	return r
}

func (r *Registry) Supported(jobType string) bool {
	_, ok := r.handlers[jobType]
	return ok
}

// Run executes a job with its timeout and returns a complete result envelope.
func (r *Registry) Run(ctx context.Context, spec generated.JobSpec) generated.JobResult {
	started := time.Now().UTC()
	result := generated.JobResult{
		JobID:     spec.ID,
		Type:      spec.Type,
		StartedAt: started.Format(time.RFC3339),
	}

	handler, ok := r.handlers[spec.Type]
	if !ok {
		result.Status = "unsupported"
		result.Error = fmt.Sprintf("job type %q not in this agent's catalog", spec.Type)
		return result
	}

	timeout := time.Duration(spec.TimeoutS) * time.Second
	jobCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	payload, err := handler(jobCtx, spec.Params)
	result.DurationMs = time.Since(started).Milliseconds()

	switch {
	case jobCtx.Err() == context.DeadlineExceeded:
		result.Status = "timeout"
		result.Error = fmt.Sprintf("exceeded %s", timeout)
	case errors.Is(err, ErrUnsupported):
		result.Status = "unsupported"
		result.Error = err.Error()
	case err != nil:
		result.Status = "error"
		result.Error = err.Error()
	default:
		result.Status = "ok"
		if raw, mErr := json.Marshal(payload); mErr == nil {
			result.Payload = raw
		}
	}
	return result
}

func (r *Registry) ping(_ context.Context, _ json.RawMessage) (any, error) {
	return generated.AgentPingResult{Pong: true}, nil
}

func (r *Registry) info(_ context.Context, _ json.RawMessage) (any, error) {
	host := Host(r.version)
	return generated.AgentInfoResult{
		Hostname:     host.Hostname,
		OS:           host.OS,
		Kernel:       host.Kernel,
		AgentVersion: r.version,
		Docker:       host.Docker,
		Pkg:          host.Pkg,
		Arch:         runtime.GOARCH,
		UptimeS:      uptimeSeconds(),
	}, nil
}

// Host gathers the AgentInfo block sent with every check-in.
func Host(agentVersion string) generated.AgentInfo {
	hostname, _ := os.Hostname()
	return generated.AgentInfo{
		Version:  agentVersion,
		Hostname: hostname,
		OS:       osPrettyName(),
		Kernel:   kernelVersion(),
		Docker:   dockerPresent(),
		Pkg:      detectPkgManager(),
	}
}

func osPrettyName() string {
	data, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return runtime.GOOS // dev machines (macOS) and exotic distros
	}
	for _, line := range strings.Split(string(data), "\n") {
		if v, ok := strings.CutPrefix(line, "PRETTY_NAME="); ok {
			return strings.Trim(v, `"`)
		}
	}
	return runtime.GOOS
}

func dockerPresent() bool {
	_, err := os.Stat("/var/run/docker.sock")
	return err == nil
}

func detectPkgManager() string {
	for path, name := range map[string]string{
		"/usr/bin/apt-get": "apt",
		"/usr/bin/dnf":     "dnf",
	} {
		if _, err := os.Stat(path); err == nil {
			return name
		}
	}
	return "none"
}
