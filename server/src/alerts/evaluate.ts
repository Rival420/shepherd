// Ingest-time rule evaluation, run after the check-in's main batch —
// docs-shepherd/02-Features/Alerting.md. Only rules whose data source was
// present in this check-in are evaluated (reconcile leaves the rest alone).
import type { DockerInspectResult, JobResult, MetricsCollectResult, UpdatesCheckResult } from "../generated/schema";
import type { AgentRow, PrevContainerState, UpdatesRow } from "../store/store";
import { loadOpenAlerts, reconcile, type Notification } from "./engine";
import { resolveThresholds, type Condition, type Thresholds } from "./rules";

function payloadOf<T>(results: JobResult[], type: string): T | null {
  const r = results.find((x) => x.type === type && x.status === "ok" && x.payload);
  return r ? (r.payload as unknown as T) : null;
}

export async function evaluateCheckin(
  env: Env,
  agent: AgentRow,
  results: JobResult[],
  prevContainers: PrevContainerState[],
  prevUpdates: UpdatesRow | null,
  now: number,
): Promise<{ stmts: D1PreparedStatement[]; notifications: Notification[] }> {
  const [settingsRow, overrides, openAlerts] = await Promise.all([
    env.DB.prepare("SELECT value FROM settings WHERE key = 'alert.thresholds'").first<{ value: string }>(),
    env.DB
      .prepare("SELECT rule, params FROM alert_rules_overrides WHERE scope = 'agent' AND scope_id = ?")
      .bind(agent.id)
      .all<{ rule: string; params: string }>(),
    loadOpenAlerts(env.DB, agent.id),
  ]);
  const t = resolveThresholds(settingsRow?.value ?? null, overrides.results);

  const evaluated: string[] = ["agent_offline"]; // a check-in IS the online signal
  const conditions: Condition[] = [];

  const metrics = payloadOf<MetricsCollectResult>(results, "metrics.collect");
  if (metrics) {
    evaluated.push("disk_high", "inodes_high", "cpu_sustained", "mem_sustained");
    conditions.push(...(await metricsConditions(env, agent.id, metrics, t, now)));
  }

  const docker = payloadOf<DockerInspectResult>(results, "docker.inspect");
  if (docker) {
    evaluated.push("container_down", "container_unhealthy", "container_restart_loop");
    conditions.push(...(await dockerConditions(env, agent.id, docker, prevContainers, openAlerts.results, t, now)));
  }

  const updates = payloadOf<UpdatesCheckResult>(results, "updates.check");
  if (updates) {
    evaluated.push("security_updates_stale", "reboot_pending");
    conditions.push(...updatesConditions(updates, prevUpdates, t, now));
  }

  return reconcile(env.DB, agent.id, agent.name, evaluated, conditions, openAlerts.results, now);
}

async function metricsConditions(
  env: Env,
  agentId: string,
  m: MetricsCollectResult,
  t: Thresholds,
  now: number,
): Promise<Condition[]> {
  const out: Condition[] = [];
  for (const d of m.disks) {
    if (d.used_pct >= t.disk_crit_pct) {
      out.push({ rule: "disk_high", subject: d.mount, severity: "critical", message: `disk ${d.mount} at ${d.used_pct.toFixed(0)}% (threshold ${t.disk_crit_pct}%)` });
    } else if (d.used_pct >= t.disk_warn_pct) {
      out.push({ rule: "disk_high", subject: d.mount, severity: "warning", message: `disk ${d.mount} at ${d.used_pct.toFixed(0)}% (threshold ${t.disk_warn_pct}%)` });
    }
    if (d.inodes_pct >= t.inodes_pct) {
      out.push({ rule: "inodes_high", subject: d.mount, severity: "warning", message: `inodes on ${d.mount} at ${d.inodes_pct.toFixed(0)}% (threshold ${t.inodes_pct}%)` });
    }
  }

  // Sustained rules: average over the window, requiring reasonable coverage
  const win = await env.DB
    .prepare(
      "SELECT AVG(cpu_pct) AS cpu, AVG(100.0 * mem_available / NULLIF(mem_total, 0)) AS mem_avail, COUNT(*) AS n FROM metrics WHERE agent_id = ? AND ts >= ?",
    )
    .bind(agentId, now - t.cpu_sustained_min * 60)
    .first<{ cpu: number | null; mem_avail: number | null; n: number }>();
  const minSamples = Math.max(3, Math.floor(t.cpu_sustained_min / 2));
  if (win && win.n >= minSamples) {
    if (win.cpu !== null && win.cpu >= t.cpu_sustained_pct) {
      out.push({ rule: "cpu_sustained", subject: "", severity: "warning", message: `CPU avg ${win.cpu.toFixed(0)}% over ${t.cpu_sustained_min} min (threshold ${t.cpu_sustained_pct}%)` });
    }
    if (win.mem_avail !== null && win.mem_avail < t.mem_available_pct) {
      out.push({ rule: "mem_sustained", subject: "", severity: "critical", message: `memory available ${win.mem_avail.toFixed(0)}% over ${t.mem_sustained_min} min (threshold ${t.mem_available_pct}%)` });
    }
  }
  return out;
}

async function dockerConditions(
  env: Env,
  agentId: string,
  d: DockerInspectResult,
  prev: PrevContainerState[],
  openAlerts: Array<{ rule: string; subject: string; severity: "warning" | "critical" }>,
  t: Thresholds,
  now: number,
): Promise<Condition[]> {
  const out: Condition[] = [];
  const prevBy = new Map(prev.map((c) => [c.name, c]));
  const curBy = new Map(d.containers.map((c) => [c.name, c]));

  for (const c of d.containers) {
    const was = prevBy.get(c.name);
    if (c.state !== "running" && was?.state === "running") {
      out.push({ rule: "container_down", subject: c.name, severity: "critical", message: `container ${c.name} is ${c.state} (was running)` });
    }
    if (c.health === "unhealthy" && was?.health === "unhealthy") {
      out.push({ rule: "container_unhealthy", subject: c.name, severity: "warning", message: `container ${c.name} unhealthy (2+ consecutive samples)` });
    }
  }

  // An already-open down alert stays active while its container is still present and not running
  for (const a of openAlerts) {
    if (a.rule !== "container_down") continue;
    const cur = curBy.get(a.subject);
    if (cur && cur.state !== "running" && !out.some((c) => c.rule === "container_down" && c.subject === a.subject)) {
      out.push({ rule: "container_down", subject: a.subject, severity: a.severity, message: `container ${a.subject} is ${cur.state} (was running)` });
    }
  }

  // Restart loop: observed transitions back into running/restarting within the window
  const loops = await env.DB
    .prepare(
      "SELECT container_name, COUNT(*) AS n FROM container_events WHERE agent_id = ? AND ts >= ? AND to_state IN ('running', 'restarting') GROUP BY container_name",
    )
    .bind(agentId, now - t.restart_loop_window_min * 60)
    .all<{ container_name: string; n: number }>();
  for (const row of loops.results) {
    if (row.n >= t.restart_loop_count && curBy.has(row.container_name)) {
      out.push({ rule: "container_restart_loop", subject: row.container_name, severity: "critical", message: `container ${row.container_name}: ${row.n} restarts in ${t.restart_loop_window_min} min` });
    }
  }
  return out;
}

function updatesConditions(u: UpdatesCheckResult, prev: UpdatesRow | null, t: Thresholds, now: number): Condition[] {
  const out: Condition[] = [];
  const securitySince = u.security_count > 0 ? (prev?.security_since ?? now) : null;
  const rebootSince = u.reboot_required ? (prev?.reboot_since ?? now) : null;

  if (securitySince !== null && now - securitySince > t.security_stale_days * 86400) {
    const days = Math.floor((now - securitySince) / 86400);
    out.push({ rule: "security_updates_stale", subject: "", severity: "warning", message: `${u.security_count} security update(s) pending for ${days} days (threshold ${t.security_stale_days})` });
  }
  if (rebootSince !== null && now - rebootSince > t.reboot_pending_days * 86400) {
    const days = Math.floor((now - rebootSince) / 86400);
    out.push({ rule: "reboot_pending", subject: "", severity: "warning", message: `reboot required for ${days} days (threshold ${t.reboot_pending_days})` });
  }
  return out;
}
