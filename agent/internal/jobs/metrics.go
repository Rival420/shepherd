// metrics.collect handler — payload spec in schema/jobs/metrics.collect.json,
// documented in docs-shepherd/02-Features/Monitoring-Metrics.md.
package jobs

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/load"
	"github.com/shirou/gopsutil/v4/mem"
	gnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"

	"shepherd/agent/internal/generated"
)

// Pseudo/ephemeral filesystems excluded from disk reporting.
var excludedFsTypes = map[string]bool{
	"tmpfs": true, "devtmpfs": true, "devfs": true, "overlay": true, "squashfs": true,
	"proc": true, "sysfs": true, "cgroup2": true, "efivarfs": true, "autofs": true,
}

// metricsState carries previous counters between samples for bytes-per-second
// deltas. The loop runs jobs sequentially, so no locking is needed.
type metricsState struct {
	at        time.Time
	cpuTimes  *cpu.TimesStat
	diskRead  uint64
	diskWrite uint64
	net       map[string][2]uint64 // iface → rx, tx
}

func (r *Registry) metrics(ctx context.Context, _ json.RawMessage) (any, error) {
	now := time.Now()
	dt := 0.0
	if !r.prev.at.IsZero() {
		dt = now.Sub(r.prev.at).Seconds()
	}
	next := metricsState{at: now, net: map[string][2]uint64{}}

	result := generated.MetricsCollectResult{
		CPU:      r.collectCPU(ctx, &next),
		Memory:   collectMemory(ctx),
		Disks:    collectDisks(ctx),
		DiskIO:   r.collectDiskIO(ctx, &next, dt),
		Net:      r.collectNet(ctx, &next, dt),
		TopProcs: collectTopProcs(ctx),
	}
	if up, err := host.UptimeWithContext(ctx); err == nil {
		result.UptimeS = int64(up)
	}

	r.prev = next
	return result, nil
}

func (r *Registry) collectCPU(ctx context.Context, next *metricsState) generated.MetricsCPU {
	out := generated.MetricsCPU{PerCore: []float64{}, Load: []float64{0, 0, 0}}

	// interval 0 = percentage since the previous call (gopsutil keeps state);
	// the very first sample after start reports 0.
	if overall, err := cpu.PercentWithContext(ctx, 0, false); err == nil && len(overall) > 0 {
		out.Percent = round1(overall[0])
	}
	if perCore, err := cpu.PercentWithContext(ctx, 0, true); err == nil {
		for _, p := range perCore {
			out.PerCore = append(out.PerCore, round1(p))
		}
	}
	if avg, err := load.AvgWithContext(ctx); err == nil {
		out.Load = []float64{avg.Load1, avg.Load5, avg.Load15}
	}

	// Steal % from the delta of cumulative CPU times (matters on VPSes).
	if times, err := cpu.TimesWithContext(ctx, false); err == nil && len(times) > 0 {
		next.cpuTimes = &times[0]
		if r.prev.cpuTimes != nil {
			dSteal := times[0].Steal - r.prev.cpuTimes.Steal
			dTotal := totalCPUTime(times[0]) - totalCPUTime(*r.prev.cpuTimes)
			if dTotal > 0 && dSteal >= 0 {
				out.Steal = round1(100 * dSteal / dTotal)
			}
		}
	}
	return out
}

func totalCPUTime(t cpu.TimesStat) float64 {
	return t.User + t.System + t.Idle + t.Nice + t.Iowait + t.Irq + t.Softirq + t.Steal + t.Guest + t.GuestNice
}

func collectMemory(ctx context.Context) generated.MetricsMemory {
	out := generated.MetricsMemory{}
	if vm, err := mem.VirtualMemoryWithContext(ctx); err == nil {
		out.Total, out.Used, out.Available = int64(vm.Total), int64(vm.Used), int64(vm.Available)
	}
	if sm, err := mem.SwapMemoryWithContext(ctx); err == nil {
		out.SwapTotal, out.SwapUsed = int64(sm.Total), int64(sm.Used)
	}
	return out
}

func collectDisks(ctx context.Context) []generated.MetricsDisk {
	disks := []generated.MetricsDisk{}
	parts, err := disk.PartitionsWithContext(ctx, false)
	if err != nil {
		return disks
	}
	seen := map[string]bool{}
	for _, p := range parts {
		if seen[p.Mountpoint] || excludedFsTypes[p.Fstype] || strings.HasPrefix(p.Mountpoint, "/var/lib/docker/") {
			continue
		}
		usage, err := disk.UsageWithContext(ctx, p.Mountpoint)
		if err != nil || usage.Total == 0 {
			continue
		}
		seen[p.Mountpoint] = true
		disks = append(disks, generated.MetricsDisk{
			Mount:     p.Mountpoint,
			Fs:        p.Fstype,
			Total:     int64(usage.Total),
			Used:      int64(usage.Used),
			UsedPct:   round1(usage.UsedPercent),
			InodesPct: round1(usage.InodesUsedPercent),
		})
	}
	sort.Slice(disks, func(i, j int) bool { return disks[i].Mount < disks[j].Mount })
	return disks
}

func (r *Registry) collectDiskIO(ctx context.Context, next *metricsState, dt float64) generated.MetricsDiskIO {
	out := generated.MetricsDiskIO{}
	counters, err := disk.IOCountersWithContext(ctx)
	if err != nil {
		return out
	}
	for _, c := range counters {
		next.diskRead += c.ReadBytes
		next.diskWrite += c.WriteBytes
	}
	if dt > 0 && next.diskRead >= r.prev.diskRead {
		out.ReadBps = int64(float64(next.diskRead-r.prev.diskRead) / dt)
	}
	if dt > 0 && next.diskWrite >= r.prev.diskWrite {
		out.WriteBps = int64(float64(next.diskWrite-r.prev.diskWrite) / dt)
	}
	return out
}

func (r *Registry) collectNet(ctx context.Context, next *metricsState, dt float64) []generated.MetricsNet {
	out := []generated.MetricsNet{}
	counters, err := gnet.IOCountersWithContext(ctx, true)
	if err != nil {
		return out
	}
	for _, c := range counters {
		if c.Name == "lo" || c.BytesRecv+c.BytesSent == 0 {
			continue
		}
		next.net[c.Name] = [2]uint64{c.BytesRecv, c.BytesSent}
		entry := generated.MetricsNet{Iface: c.Name, RxBytes: int64(c.BytesRecv), TxBytes: int64(c.BytesSent)}
		if prev, ok := r.prev.net[c.Name]; ok && dt > 0 && c.BytesRecv >= prev[0] && c.BytesSent >= prev[1] {
			entry.RxBps = int64(float64(c.BytesRecv-prev[0]) / dt)
			entry.TxBps = int64(float64(c.BytesSent-prev[1]) / dt)
		}
		out = append(out, entry)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Iface < out[j].Iface })
	return out
}

func collectTopProcs(ctx context.Context) generated.MetricsTopProcs {
	out := generated.MetricsTopProcs{CPU: []generated.TopProc{}, Mem: []generated.TopProc{}}
	procs, err := process.ProcessesWithContext(ctx)
	if err != nil {
		return out
	}
	type sample struct {
		pid  int32
		name string
		cpu  float64
		mem  float64
	}
	samples := make([]sample, 0, len(procs))
	for _, p := range procs {
		name, err := p.NameWithContext(ctx)
		if err != nil || name == "" {
			continue
		}
		cpuPct, _ := p.CPUPercentWithContext(ctx) // average since process start on first sample
		memPct, _ := p.MemoryPercentWithContext(ctx)
		samples = append(samples, sample{pid: p.Pid, name: name, cpu: cpuPct, mem: float64(memPct)})
	}

	byCPU := make([]sample, len(samples))
	copy(byCPU, samples)
	sort.Slice(byCPU, func(i, j int) bool { return byCPU[i].cpu > byCPU[j].cpu })
	sort.Slice(samples, func(i, j int) bool { return samples[i].mem > samples[j].mem })

	for i := 0; i < len(byCPU) && i < 5; i++ {
		out.CPU = append(out.CPU, generated.TopProc{Pid: int64(byCPU[i].pid), Name: byCPU[i].name, Pct: round1(byCPU[i].cpu)})
	}
	for i := 0; i < len(samples) && i < 5; i++ {
		out.Mem = append(out.Mem, generated.TopProc{Pid: int64(samples[i].pid), Name: samples[i].name, Pct: round1(samples[i].mem)})
	}
	return out
}

func round1(v float64) float64 {
	return float64(int64(v*10+0.5)) / 10
}
