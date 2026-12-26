// Code generated from schema/ by scripts/codegen.mjs — DO NOT EDIT.

package generated

import "encoding/json"

type AgentInfo struct {
	Version string `json:"version"` // agent semver
	Hostname string `json:"hostname"`
	OS string `json:"os"` // e.g. 'ubuntu 24.04'
	Kernel string `json:"kernel"`
	Docker bool `json:"docker"` // docker socket present
	Pkg string `json:"pkg"` // detected package manager
}

type JobResult struct {
	JobID string `json:"job_id"`
	Type string `json:"type"`
	Status string `json:"status"`
	StartedAt string `json:"started_at"` // UTC ISO-8601
	DurationMs int64 `json:"duration_ms"`
	Error string `json:"error,omitempty"` // only when status != ok
	Payload json.RawMessage `json:"payload,omitempty"` // job-type-specific, see schema/jobs/
}

type JobSpec struct {
	ID string `json:"id"`
	Type string `json:"type"`
	TimeoutS int64 `json:"timeout_s"`
	ReportNow bool `json:"report_now"`
	Params json.RawMessage `json:"params"`
}

type CheckinRequest struct {
	Agent AgentInfo `json:"agent"`
	Results []JobResult `json:"results"`
}

type CheckinResponse struct {
	Jobs []JobSpec `json:"jobs"`
	PollIntervalS int64 `json:"poll_interval_s"`
}

type EnrollRequest struct {
	EnrollToken string `json:"enroll_token"`
	Hostname string `json:"hostname"`
}

type EnrollResponse struct {
	AgentID string `json:"agent_id"`
	AgentToken string `json:"agent_token"`
}

type ApiErrorBody struct {
	Code string `json:"code"`
	Message string `json:"message"`
}

type ApiError struct {
	Error ApiErrorBody `json:"error"`
}

type AgentInfoParams struct {
}

type AgentInfoResult struct {
	Hostname string `json:"hostname"`
	OS string `json:"os"`
	Kernel string `json:"kernel"`
	AgentVersion string `json:"agent_version"`
	Docker bool `json:"docker"`
	Pkg string `json:"pkg"`
	Arch string `json:"arch"`
	UptimeS int64 `json:"uptime_s"`
}

type AgentPingParams struct {
}

type AgentPingResult struct {
	Pong bool `json:"pong"`
}

type CveCheckParams struct {
}

type CvePackage struct {
	Name string `json:"name"` // source package
	Current string `json:"current"`
	FixedVersion string `json:"fixed_version"` // version the pending update installs
	Cves []string `json:"cves"`
}

type CveCheckResult struct {
	PackageManager string `json:"package_manager"`
	Packages []CvePackage `json:"packages"` // kernel last
}

type DockerCheckupdatesParams struct {
}

type ImageUpdate struct {
	Name string `json:"name"` // container name
	ImageRef string `json:"image_ref"`
	LocalDigest string `json:"local_digest"`
	RemoteDigest string `json:"remote_digest"`
	UpdateAvailable bool `json:"update_available"`
}

type DockerCheckupdatesResult struct {
	Containers []ImageUpdate `json:"containers"`
	Skipped int64 `json:"skipped"` // pinned/local/unreachable images
}

type DockerInspectParams struct {
}

type DockerSystemDf struct {
	ImagesB int64 `json:"images_b"`
	ContainersB int64 `json:"containers_b"`
	VolumesB int64 `json:"volumes_b"`
	BuildCacheB int64 `json:"build_cache_b"`
}

type DockerContainer struct {
	ID string `json:"id"` // full container id
	Name string `json:"name"`
	Image string `json:"image"`
	State string `json:"state"`
	Health string `json:"health"`
	RestartCount int64 `json:"restart_count"`
	StartedAt string `json:"started_at"` // RFC3339, empty when never started
	ExitCode int64 `json:"exit_code,omitempty"` // meaningful for exited containers
	FinishedAt string `json:"finished_at,omitempty"` // RFC3339, exited containers
	CPUPct float64 `json:"cpu_pct"`
	MemUsedB int64 `json:"mem_used_b"`
	MemLimitB int64 `json:"mem_limit_b"` // 0 = unlimited
	Ports []string `json:"ports"`
	ComposeProject string `json:"compose_project"` // com.docker.compose.project label, empty if none
}

type DockerInspectResult struct {
	DockerVersion string `json:"docker_version"`
	SystemDf DockerSystemDf `json:"system_df"`
	Containers []DockerContainer `json:"containers"`
}

type DockerLogsParams struct {
	Name string `json:"name"`
	Tail int64 `json:"tail,omitempty"` // lines, default 200, max 1000
}

type DockerLogsResult struct {
	Name string `json:"name"`
	Lines string `json:"lines"` // log text, head-truncated to 64 KiB
	Truncated bool `json:"truncated"`
}

type DockerRestartParams struct {
	Name string `json:"name"` // container name
}

type DockerRestartResult struct {
	Name string `json:"name"`
	Restarted bool `json:"restarted"`
}

type DockerUpdateParams struct {
	Name string `json:"name"`
}

type DockerUpdateResult struct {
	Name string `json:"name"`
	ImageRef string `json:"image_ref"`
	OldDigest string `json:"old_digest"`
	NewDigest string `json:"new_digest"`
	Updated bool `json:"updated"`
}

type MetricsCollectParams struct {
}

type MetricsCPU struct {
	Percent float64 `json:"percent"` // overall CPU %
	PerCore []float64 `json:"per_core"`
	Load []float64 `json:"load"` // 1/5/15 min load averages
	Steal float64 `json:"steal"` // steal % — matters on VPSes
}

type MetricsMemory struct {
	Total int64 `json:"total"`
	Used int64 `json:"used"`
	Available int64 `json:"available"`
	SwapTotal int64 `json:"swap_total"`
	SwapUsed int64 `json:"swap_used"`
}

type MetricsDisk struct {
	Mount string `json:"mount"`
	Fs string `json:"fs"`
	Total int64 `json:"total"`
	Used int64 `json:"used"`
	UsedPct float64 `json:"used_pct"`
	InodesPct float64 `json:"inodes_pct"` // inode usage % — silent killer on small VPSes
}

type MetricsDiskIO struct {
	ReadBps int64 `json:"read_bps"` // delta since last sample
	WriteBps int64 `json:"write_bps"`
}

type MetricsNet struct {
	Iface string `json:"iface"`
	RxBps int64 `json:"rx_bps"` // delta since last sample
	TxBps int64 `json:"tx_bps"`
	RxBytes int64 `json:"rx_bytes"` // total since boot
	TxBytes int64 `json:"tx_bytes"`
}

type TopProc struct {
	Pid int64 `json:"pid"`
	Name string `json:"name"`
	Pct float64 `json:"pct"`
}

type MetricsTopProcs struct {
	CPU []TopProc `json:"cpu"`
	Mem []TopProc `json:"mem"`
}

type MetricsCollectResult struct {
	CPU MetricsCPU `json:"cpu"`
	Memory MetricsMemory `json:"memory"`
	Disks []MetricsDisk `json:"disks"`
	DiskIO MetricsDiskIO `json:"disk_io"`
	Net []MetricsNet `json:"net"`
	UptimeS int64 `json:"uptime_s"`
	TopProcs MetricsTopProcs `json:"top_procs"`
}

type SystemRebootParams struct {
}

type SystemRebootResult struct {
	ScheduledInS int64 `json:"scheduled_in_s"`
}

type UpdatesApplyParams struct {
	Mode string `json:"mode"`
}

type UpdatesApplyResult struct {
	PackageManager string `json:"package_manager"`
	Mode string `json:"mode"`
	UpgradedCount int64 `json:"upgraded_count"`
	RebootRequired bool `json:"reboot_required"`
	OutputTail string `json:"output_tail"` // last ~8KB of package-manager output
}

type UpdatesCheckParams struct {
}

type PendingUpdate struct {
	Name string `json:"name"`
	Current string `json:"current"`
	Candidate string `json:"candidate"`
	Security bool `json:"security"`
}

type UpdatesCheckResult struct {
	PackageManager string `json:"package_manager"`
	Updates []PendingUpdate `json:"updates"`
	SecurityCount int64 `json:"security_count"`
	TotalCount int64 `json:"total_count"`
	RebootRequired bool `json:"reboot_required"`
}

// JobTypes is the catalog of job types defined in schema/jobs/.
var JobTypes = []string{"agent.info", "agent.ping", "cve.check", "docker.checkupdates", "docker.inspect", "docker.logs", "docker.restart", "docker.update", "metrics.collect", "system.reboot", "updates.apply", "updates.check"}
