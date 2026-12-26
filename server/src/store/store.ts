// D1 access layer. All multi-statement writes go through env.DB.batch()
// (atomic — docs-shepherd/03-Data-Model/Database-Schema.md).

export interface AgentRow {
  id: string;
  name: string;
  hostname: string;
  os: string;
  kernel: string;
  agent_version: string;
  token_hash: string;
  capabilities: string;
  last_seen: number | null;
  status: "active" | "paused" | "revoked";
  created_at: number;
  auto_security_updates: number;
}

export interface JobRow {
  id: string;
  agent_id: string;
  type: string;
  params: string;
  status: "queued" | "delivered" | "done" | "error" | "timeout" | "unsupported";
  origin: string;
  queued_at: number;
  delivered_at: number | null;
  reported_at: number | null;
  result_error: string | null;
}

export interface EnrollTokenRow {
  token_hash: string;
  uses_left: number;
  expires_at: number;
  created_at: number;
}

export function getAgentById(db: D1Database, id: string) {
  return db.prepare("SELECT * FROM agents WHERE id = ?").bind(id).first<AgentRow>();
}

export interface AgentSnapshotRow extends Omit<AgentRow, "token_hash"> {
  metrics_ts: number | null;
  cpu_pct: number | null;
  cpu_steal: number | null;
  mem_used: number | null;
  mem_total: number | null;
  worst_disk_pct: number | null;
  containers_total: number;
  containers_running: number;
  updates_total: number | null;
  updates_security: number | null;
  reboot_required: number | null;
  cve_kev: number;
  cve_critical: number;
}

export interface UpdatesRow {
  agent_id: string;
  package_manager: string;
  total_count: number;
  security_count: number;
  reboot_required: number;
  packages: string;
  checked_at: number;
  security_since: number | null;
  reboot_since: number | null;
}

export function getUpdates(db: D1Database, agentId: string) {
  return db.prepare("SELECT * FROM updates WHERE agent_id = ?").bind(agentId).first<UpdatesRow>();
}

/** Fleet overview: every agent joined with its latest metrics sample + container counts. */
export function listAgents(db: D1Database) {
  return db
    .prepare(
      `SELECT a.id, a.name, a.hostname, a.os, a.kernel, a.agent_version, a.capabilities, a.last_seen, a.status, a.created_at, a.auto_security_updates,
              m.ts AS metrics_ts, m.cpu_pct, m.cpu_steal, m.mem_used, m.mem_total, m.worst_disk_pct,
              COALESCE(cs.total, 0) AS containers_total,
              COALESCE(cs.running, 0) AS containers_running,
              COALESCE(iu.updates_available, 0) AS image_updates_available,
              u.total_count AS updates_total, u.security_count AS updates_security, u.reboot_required,
              COALESCE(cv.kev_count, 0) AS cve_kev, COALESCE(cv.critical_count, 0) AS cve_critical
       FROM agents a
       LEFT JOIN metrics m ON m.agent_id = a.id
         AND m.ts = (SELECT MAX(ts) FROM metrics WHERE agent_id = a.id)
       LEFT JOIN updates u ON u.agent_id = a.id
       LEFT JOIN containers_snapshot cs ON cs.agent_id = a.id
       LEFT JOIN image_updates iu ON iu.agent_id = a.id
       LEFT JOIN cve_scans cv ON cv.agent_id = a.id
       ORDER BY a.id`,
    )
    .all<AgentSnapshotRow>();
}

export interface MetricRow {
  ts: number;
  cpu_pct: number;
  cpu_steal: number;
  load1: number;
  mem_total: number;
  mem_used: number;
  mem_available: number;
  swap_used: number;
  worst_disk_pct: number;
}

/**
 * Time series for charts: raw samples (last 48 h) seamlessly extended backwards
 * with 5-min buckets from metrics_5m for longer ranges. Bucket rows are mapped
 * onto the raw column names (avg values) so consumers see one shape.
 */
export async function metricsRange(db: D1Database, agentId: string, fromTs: number) {
  const oldestRaw = await db
    .prepare("SELECT MIN(ts) AS t FROM metrics WHERE agent_id = ?")
    .bind(agentId)
    .first<{ t: number | null }>();
  const boundary = oldestRaw?.t ?? Math.floor(Date.now() / 1000);

  const [down, raw] = await db.batch<MetricRow>([
    db
      .prepare(
        "SELECT ts, cpu_avg AS cpu_pct, steal_avg AS cpu_steal, load1_avg AS load1, mem_total, mem_used_avg AS mem_used, mem_available_avg AS mem_available, swap_used_avg AS swap_used, disk_avg AS worst_disk_pct FROM metrics_5m WHERE agent_id = ? AND ts >= ? AND ts < ? ORDER BY ts",
      )
      .bind(agentId, fromTs, boundary),
    db
      .prepare(
        "SELECT ts, cpu_pct, cpu_steal, load1, mem_total, mem_used, mem_available, swap_used, worst_disk_pct FROM metrics WHERE agent_id = ? AND ts >= ? ORDER BY ts",
      )
      .bind(agentId, fromTs),
  ]);
  return { results: [...down.results, ...raw.results] };
}

export function getJobWithRaw(db: D1Database, jobIdParam: string) {
  return db
    .prepare(
      `SELECT j.*, r.payload AS raw_payload, r.status AS raw_status
       FROM jobs j LEFT JOIN job_results_raw r ON r.job_id = j.id
       WHERE j.id = ?`,
    )
    .bind(jobIdParam)
    .first<JobRow & { raw_payload: string | null; raw_status: string | null }>();
}

export function latestMetricDetail(db: D1Database, agentId: string) {
  return db
    .prepare("SELECT ts, detail FROM metrics WHERE agent_id = ? ORDER BY ts DESC LIMIT 1")
    .bind(agentId)
    .first<{ ts: number; detail: string }>();
}

export function getEnrollToken(db: D1Database, tokenHash: string) {
  return db.prepare("SELECT * FROM enroll_tokens WHERE token_hash = ?").bind(tokenHash).first<EnrollTokenRow>();
}

export function queuedJobs(db: D1Database, agentId: string, limit = 10) {
  return db
    .prepare("SELECT * FROM jobs WHERE agent_id = ? AND status = 'queued' ORDER BY id LIMIT ?")
    .bind(agentId, limit)
    .all<JobRow>();
}

export function listJobs(db: D1Database, agentId: string, limit = 50) {
  return db
    .prepare("SELECT * FROM jobs WHERE agent_id = ? ORDER BY id DESC LIMIT ?")
    .bind(agentId, limit)
    .all<JobRow>();
}

export interface ContainerRow {
  agent_id: string;
  container_id: string;
  name: string;
  image: string;
  state: string;
  health: string;
  restart_count: number;
  cpu_pct: number;
  mem_used: number;
  mem_limit: number;
  ports: string;
  compose_project: string;
  started_at: string;
  updated_at: number;
}

export interface PrevContainerState {
  name: string;
  state: string;
  health: string;
}

export interface ContainerSnapshotRow {
  agent_id: string;
  running: number;
  total: number;
  data: string; // DockerInspectResult JSON
  updated_at: number;
}

export function getContainerSnapshot(db: D1Database, agentId: string) {
  return db.prepare("SELECT * FROM containers_snapshot WHERE agent_id = ?").bind(agentId).first<ContainerSnapshotRow>();
}

export interface ImageUpdatesRow {
  agent_id: string;
  updates_available: number;
  data: string; // DockerCheckupdatesResult JSON
  checked_at: number;
}

export function getImageUpdates(db: D1Database, agentId: string) {
  return db.prepare("SELECT * FROM image_updates WHERE agent_id = ?").bind(agentId).first<ImageUpdatesRow>();
}

/** Remove an agent and every row that references it — one atomic batch. */
export function deleteAgent(db: D1Database, agentId: string) {
  const tables = [
    "alerts",
    "jobs",
    "job_results_raw",
    "metrics",
    "metrics_5m",
    "containers_snapshot",
    "container_events",
    "image_updates",
    "updates",
    "cve_scans",
    "agent_tags",
  ];
  return db.batch([
    ...tables.map((t) => db.prepare(`DELETE FROM ${t} WHERE agent_id = ?`).bind(agentId)),
    db.prepare("DELETE FROM alert_rules_overrides WHERE scope = 'agent' AND scope_id = ?").bind(agentId),
    db.prepare("DELETE FROM agents WHERE id = ?").bind(agentId),
  ]);
}

/** Previous per-container states (for event derivation + alert rules) out of the snapshot JSON. */
export function prevContainerStates(snapshot: ContainerSnapshotRow | null): PrevContainerState[] {
  if (!snapshot) return [];
  try {
    const data = JSON.parse(snapshot.data) as { containers?: Array<{ name?: string; state?: string; health?: string }> };
    return (data.containers ?? [])
      .filter((c) => typeof c.name === "string")
      .map((c) => ({ name: c.name as string, state: String(c.state ?? "unknown"), health: String(c.health ?? "none") }));
  } catch {
    return [];
  }
}

export function listContainerEvents(db: D1Database, agentId: string, fromTs: number) {
  return db
    .prepare("SELECT container_name, from_state, to_state, ts FROM container_events WHERE agent_id = ? AND ts >= ? ORDER BY ts DESC LIMIT 100")
    .bind(agentId, fromTs)
    .all<{ container_name: string; from_state: string; to_state: string; ts: number }>();
}

export function latestRawPayload(db: D1Database, agentId: string, type: string) {
  return db
    .prepare("SELECT payload, reported_at FROM job_results_raw WHERE agent_id = ? AND type = ? AND status = 'ok' ORDER BY reported_at DESC LIMIT 1")
    .bind(agentId, type)
    .first<{ payload: string; reported_at: number }>();
}

export async function getSettingInt(db: D1Database, key: string, fallback: number): Promise<number> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  if (!row) return fallback;
  const n = Number.parseInt(row.value, 10);
  return Number.isFinite(n) ? n : fallback;
}
