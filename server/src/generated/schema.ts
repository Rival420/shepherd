// Code generated from schema/ by scripts/codegen.mjs — DO NOT EDIT.

export interface AgentInfo {
  /** agent semver */
  version: string;
  hostname: string;
  /** e.g. 'ubuntu 24.04' */
  os: string;
  kernel: string;
  /** docker socket present */
  docker: boolean;
  /** detected package manager */
  pkg: "apt" | "dnf" | "none";
}

export interface JobResult {
  job_id: string;
  type: string;
  status: "ok" | "error" | "timeout" | "unsupported";
  /** UTC ISO-8601 */
  started_at: string;
  duration_ms: number;
  /** only when status != ok */
  error?: string;
  /** job-type-specific, see schema/jobs/ */
  payload?: Record<string, unknown>;
}

export interface JobSpec {
  id: string;
  type: string;
  timeout_s: number;
  report_now: boolean;
  params: Record<string, unknown>;
}

export interface CheckinRequest {
  agent: AgentInfo;
  results: JobResult[];
}

export interface CheckinResponse {
  jobs: JobSpec[];
  poll_interval_s: number;
}

export interface EnrollRequest {
  enroll_token: string;
  hostname: string;
}

export interface EnrollResponse {
  agent_id: string;
  agent_token: string;
}

export interface ApiErrorBody {
  code: string;
  message: string;
}

export interface ApiError {
  error: ApiErrorBody;
}

export interface AgentInfoParams {
}

export interface AgentInfoResult {
  hostname: string;
  os: string;
  kernel: string;
  agent_version: string;
  docker: boolean;
  pkg: "apt" | "dnf" | "none";
  arch: string;
  uptime_s: number;
}

export interface AgentPingParams {
}

export interface AgentPingResult {
  pong: boolean;
}

export interface CveCheckParams {
}

export interface CvePackage {
  /** source package */
  name: string;
  current: string;
  /** version the pending update installs */
  fixed_version: string;
  cves: string[];
}

export interface CveCheckResult {
  package_manager: "apt" | "dnf";
  /** kernel last */
  packages: CvePackage[];
}

export interface DockerCheckupdatesParams {
}

export interface ImageUpdate {
  /** container name */
  name: string;
  image_ref: string;
  local_digest: string;
  remote_digest: string;
  update_available: boolean;
}

export interface DockerCheckupdatesResult {
  containers: ImageUpdate[];
  /** pinned/local/unreachable images */
  skipped: number;
}

export interface DockerInspectParams {
}

export interface DockerSystemDf {
  images_b: number;
  containers_b: number;
  volumes_b: number;
  build_cache_b: number;
}

export interface DockerContainer {
  /** full container id */
  id: string;
  name: string;
  image: string;
  state: "running" | "exited" | "restarting" | "paused" | "dead" | "created" | "removing";
  health: "healthy" | "unhealthy" | "starting" | "none";
  restart_count: number;
  /** RFC3339, empty when never started */
  started_at: string;
  /** meaningful for exited containers */
  exit_code?: number;
  /** RFC3339, exited containers */
  finished_at?: string;
  cpu_pct: number;
  mem_used_b: number;
  /** 0 = unlimited */
  mem_limit_b: number;
  ports: string[];
  /** com.docker.compose.project label, empty if none */
  compose_project: string;
}

export interface DockerInspectResult {
  docker_version: string;
  system_df: DockerSystemDf;
  containers: DockerContainer[];
}

export interface DockerLogsParams {
  name: string;
  /** lines, default 200, max 1000 */
  tail?: number;
}

export interface DockerLogsResult {
  name: string;
  /** log text, head-truncated to 64 KiB */
  lines: string;
  truncated: boolean;
}

export interface DockerRestartParams {
  /** container name */
  name: string;
}

export interface DockerRestartResult {
  name: string;
  restarted: boolean;
}

export interface DockerUpdateParams {
  name: string;
}

export interface DockerUpdateResult {
  name: string;
  image_ref: string;
  old_digest: string;
  new_digest: string;
  updated: boolean;
}

export interface MetricsCollectParams {
}

export interface MetricsCPU {
  /** overall CPU % */
  percent: number;
  per_core: number[];
  /** 1/5/15 min load averages */
  load: number[];
  /** steal % — matters on VPSes */
  steal: number;
}

export interface MetricsMemory {
  total: number;
  used: number;
  available: number;
  swap_total: number;
  swap_used: number;
}

export interface MetricsDisk {
  mount: string;
  fs: string;
  total: number;
  used: number;
  used_pct: number;
  /** inode usage % — silent killer on small VPSes */
  inodes_pct: number;
}

export interface MetricsDiskIO {
  /** delta since last sample */
  read_bps: number;
  write_bps: number;
}

export interface MetricsNet {
  iface: string;
  /** delta since last sample */
  rx_bps: number;
  tx_bps: number;
  /** total since boot */
  rx_bytes: number;
  tx_bytes: number;
}

export interface TopProc {
  pid: number;
  name: string;
  pct: number;
}

export interface MetricsTopProcs {
  cpu: TopProc[];
  mem: TopProc[];
}

export interface MetricsCollectResult {
  cpu: MetricsCPU;
  memory: MetricsMemory;
  disks: MetricsDisk[];
  disk_io: MetricsDiskIO;
  net: MetricsNet[];
  uptime_s: number;
  top_procs: MetricsTopProcs;
}

export interface SystemRebootParams {
}

export interface SystemRebootResult {
  scheduled_in_s: number;
}

export interface UpdatesApplyParams {
  mode: "all" | "security";
}

export interface UpdatesApplyResult {
  package_manager: "apt" | "dnf";
  mode: "all" | "security";
  upgraded_count: number;
  reboot_required: boolean;
  /** last ~8KB of package-manager output */
  output_tail: string;
}

export interface UpdatesCheckParams {
}

export interface PendingUpdate {
  name: string;
  current: string;
  candidate: string;
  security: boolean;
}

export interface UpdatesCheckResult {
  package_manager: "apt" | "dnf";
  updates: PendingUpdate[];
  security_count: number;
  total_count: number;
  reboot_required: boolean;
}

export const JOB_TYPES = ["agent.info","agent.ping","cve.check","docker.checkupdates","docker.inspect","docker.logs","docker.restart","docker.update","metrics.collect","system.reboot","updates.apply","updates.check"] as const;
export type JobType = (typeof JOB_TYPES)[number];
