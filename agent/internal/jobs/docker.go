// docker.inspect + docker.restart handlers — talk to the local Docker Engine
// API over the unix socket (no SDK, no TCP, read-only except restart).
// Payload spec: schema/jobs/docker.inspect.json;
// docs: docs-shepherd/02-Features/Docker-Monitoring.md
package jobs

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"

	"shepherd/agent/internal/generated"
)

const dockerSocket = "/var/run/docker.sock"

// statsConcurrency bounds parallel per-container stats calls; each takes ~1s
// (the stats endpoint samples twice to compute CPU deltas).
const statsConcurrency = 8

var dockerHTTP = &http.Client{
	Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", dockerSocket)
		},
	},
}

func dockerGet(ctx context.Context, path string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker"+path, nil)
	if err != nil {
		return err
	}
	res, err := dockerHTTP.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("docker API %s: %s", path, res.Status)
	}
	return json.NewDecoder(res.Body).Decode(out)
}

func requireDocker() error {
	if _, err := os.Stat(dockerSocket); err != nil {
		return fmt.Errorf("%w: no docker socket at %s", ErrUnsupported, dockerSocket)
	}
	return nil
}

// ---- docker.inspect ---------------------------------------------------------

type dockerListEntry struct {
	ID     string            `json:"Id"`
	Names  []string          `json:"Names"`
	Image  string            `json:"Image"`
	State  string            `json:"State"`
	Labels map[string]string `json:"Labels"`
	Ports  []struct {
		IP          string `json:"IP"`
		PrivatePort int    `json:"PrivatePort"`
		PublicPort  int    `json:"PublicPort"`
		Type        string `json:"Type"`
	} `json:"Ports"`
}

type dockerInspectEntry struct {
	RestartCount int `json:"RestartCount"`
	State        struct {
		Status     string `json:"Status"`
		ExitCode   int    `json:"ExitCode"`
		StartedAt  string `json:"StartedAt"`
		FinishedAt string `json:"FinishedAt"`
		Health     *struct {
			Status string `json:"Status"`
		} `json:"Health"`
	} `json:"State"`
}

type dockerStats struct {
	CPUStats    dockerCPUStats `json:"cpu_stats"`
	PreCPUStats dockerCPUStats `json:"precpu_stats"`
	MemoryStats struct {
		Usage uint64            `json:"usage"`
		Limit uint64            `json:"limit"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
}

type dockerCPUStats struct {
	CPUUsage struct {
		TotalUsage uint64 `json:"total_usage"`
	} `json:"cpu_usage"`
	SystemUsage uint64 `json:"system_cpu_usage"`
	OnlineCPUs  int    `json:"online_cpus"`
}

func (r *Registry) dockerInspect(ctx context.Context, _ json.RawMessage) (any, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}

	var version struct {
		Version string `json:"Version"`
	}
	if err := dockerGet(ctx, "/version", &version); err != nil {
		return nil, fmt.Errorf("docker version: %w", err)
	}

	var list []dockerListEntry
	if err := dockerGet(ctx, "/containers/json?all=1", &list); err != nil {
		return nil, fmt.Errorf("container list: %w", err)
	}

	result := generated.DockerInspectResult{
		DockerVersion: version.Version,
		Containers:    make([]generated.DockerContainer, len(list)),
		SystemDf:      collectSystemDf(ctx),
	}

	sem := make(chan struct{}, statsConcurrency)
	var wg sync.WaitGroup
	for i, entry := range list {
		wg.Add(1)
		go func(i int, entry dockerListEntry) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			result.Containers[i] = r.inspectOne(ctx, entry)
		}(i, entry)
	}
	wg.Wait()

	sort.Slice(result.Containers, func(i, j int) bool { return result.Containers[i].Name < result.Containers[j].Name })
	return result, nil
}

func (r *Registry) inspectOne(ctx context.Context, entry dockerListEntry) generated.DockerContainer {
	name := entry.ID[:12]
	if len(entry.Names) > 0 {
		name = strings.TrimPrefix(entry.Names[0], "/")
	}
	c := generated.DockerContainer{
		ID:             entry.ID,
		Name:           name,
		Image:          entry.Image,
		State:          entry.State,
		Health:         "none",
		Ports:          formatPorts(entry),
		ComposeProject: entry.Labels["com.docker.compose.project"],
	}

	var ins dockerInspectEntry
	if err := dockerGet(ctx, "/containers/"+entry.ID+"/json", &ins); err == nil {
		c.RestartCount = int64(ins.RestartCount)
		c.StartedAt = zeroTimeToEmpty(ins.State.StartedAt)
		c.FinishedAt = zeroTimeToEmpty(ins.State.FinishedAt)
		c.ExitCode = int64(ins.State.ExitCode)
		if ins.State.Health != nil && ins.State.Health.Status != "" {
			c.Health = ins.State.Health.Status
		}
	}

	if entry.State == "running" {
		var st dockerStats
		if err := dockerGet(ctx, "/containers/"+entry.ID+"/stats?stream=false", &st); err == nil {
			c.CPUPct = round1(cpuPercent(st))
			used := st.MemoryStats.Usage
			if inactive, ok := st.MemoryStats.Stats["inactive_file"]; ok && inactive < used {
				used -= inactive // cgroup v2: exclude reclaimable page cache
			}
			c.MemUsedB = int64(used)
			c.MemLimitB = int64(st.MemoryStats.Limit)
		}
	}
	return c
}

func cpuPercent(st dockerStats) float64 {
	cpuDelta := float64(st.CPUStats.CPUUsage.TotalUsage) - float64(st.PreCPUStats.CPUUsage.TotalUsage)
	sysDelta := float64(st.CPUStats.SystemUsage) - float64(st.PreCPUStats.SystemUsage)
	cpus := st.CPUStats.OnlineCPUs
	if cpus == 0 {
		cpus = 1
	}
	if sysDelta <= 0 || cpuDelta < 0 {
		return 0
	}
	return cpuDelta / sysDelta * float64(cpus) * 100
}

func formatPorts(entry dockerListEntry) []string {
	seen := map[string]bool{}
	ports := []string{}
	for _, p := range entry.Ports {
		var s string
		if p.PublicPort > 0 {
			ip := p.IP
			if ip == "" {
				ip = "0.0.0.0"
			}
			s = fmt.Sprintf("%s:%d->%d/%s", ip, p.PublicPort, p.PrivatePort, p.Type)
		} else {
			s = fmt.Sprintf("%d/%s", p.PrivatePort, p.Type)
		}
		if !seen[s] {
			seen[s] = true
			ports = append(ports, s)
		}
	}
	sort.Strings(ports)
	return ports
}

func collectSystemDf(ctx context.Context) generated.DockerSystemDf {
	// system/df can be slow on busy hosts; give it a slice of the job budget
	// and degrade to zeros rather than failing the whole inspection.
	dfCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	var df struct {
		LayersSize int64 `json:"LayersSize"`
		Containers []struct {
			SizeRw int64 `json:"SizeRw"`
		} `json:"Containers"`
		Volumes []struct {
			UsageData *struct {
				Size int64 `json:"Size"`
			} `json:"UsageData"`
		} `json:"Volumes"`
		BuildCache []struct {
			Size int64 `json:"Size"`
		} `json:"BuildCache"`
	}
	out := generated.DockerSystemDf{}
	if err := dockerGet(dfCtx, "/system/df", &df); err != nil {
		return out
	}
	out.ImagesB = df.LayersSize
	for _, c := range df.Containers {
		out.ContainersB += c.SizeRw
	}
	for _, v := range df.Volumes {
		if v.UsageData != nil && v.UsageData.Size > 0 {
			out.VolumesB += v.UsageData.Size
		}
	}
	for _, b := range df.BuildCache {
		out.BuildCacheB += b.Size
	}
	return out
}

func zeroTimeToEmpty(t string) string {
	if strings.HasPrefix(t, "0001-01-01") {
		return ""
	}
	return t
}

// ---- docker.restart ---------------------------------------------------------

// validContainerName enforces docker's [a-zA-Z0-9][a-zA-Z0-9_.-]* shape so
// names are always safe to embed in API paths.
func validContainerName(name string) bool {
	if name == "" {
		return false
	}
	for i, ch := range name {
		ok := ch == '_' || ch == '.' || ch == '-' ||
			(ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')
		if !ok || (i == 0 && (ch == '_' || ch == '.' || ch == '-')) {
			return false
		}
	}
	return true
}

func (r *Registry) dockerRestart(ctx context.Context, params json.RawMessage) (any, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}
	var p generated.DockerRestartParams
	if err := json.Unmarshal(params, &p); err != nil || !validContainerName(p.Name) {
		return nil, fmt.Errorf("docker.restart: valid params.name required")
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://docker/containers/"+p.Name+"/restart?t=10", nil)
	if err != nil {
		return nil, err
	}
	res, err := dockerHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent {
		return nil, fmt.Errorf("docker restart %s: %s", p.Name, res.Status)
	}
	return generated.DockerRestartResult{Name: p.Name, Restarted: true}, nil
}
