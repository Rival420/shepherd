// Recurring-job scheduler + retention, driven by Cron Triggers —
// docs-shepherd/01-Architecture/Server.md, docs-shepherd/02-Features/Job-System.md.
import { dueReminders, loadOpenAlerts, reconcile, type Notification } from "../alerts/engine";
import { dispatch } from "../alerts/notify";
import { resolveThresholds } from "../alerts/rules";
import { cveMaintenanceStmts } from "../cve/cve";
import { jobId } from "../lib/ids";
import { nowEpoch } from "../lib/http";

interface ScheduleRow {
  id: string;
  job_type: string;
  params: string;
  interval_s: number;
  target: string;
  enabled: number;
  next_due_at: number;
}

// A 'delivered' job whose result never arrived (agent crash mid-job) goes back
// to 'queued' after this long — at-least-once delivery per Communication-Protocol.
const REDELIVER_AFTER_S = 900;

const METRICS_RAW_RETENTION_S = 48 * 3600;
const JOB_LOG_RETENTION_S = 14 * 24 * 3600;
const ALERTS_RETENTION_S = 90 * 24 * 3600;
const METRICS_5M_RETENTION_S = 30 * 24 * 3600;
const CONTAINER_EVENTS_RETENTION_S = 7 * 24 * 3600;

/** Every minute: requeue stale deliveries, expand due schedules, offline alerts + reminders. */
export async function runMinuteTick(env: Env): Promise<void> {
  const now = nowEpoch();

  await env.DB
    .prepare("UPDATE jobs SET status = 'queued', delivered_at = NULL WHERE status = 'delivered' AND delivered_at < ?")
    .bind(now - REDELIVER_AFTER_S)
    .run();

  await evaluateOfflineAndReminders(env, now);

  const due = await env.DB
    .prepare("SELECT * FROM schedules WHERE enabled = 1 AND next_due_at <= ?")
    .bind(now)
    .all<ScheduleRow>();
  if (due.results.length === 0) return;

  const [agents, tags, pending] = await Promise.all([
    env.DB.prepare("SELECT id, capabilities FROM agents WHERE status = 'active'").all<{ id: string; capabilities: string }>(),
    env.DB.prepare("SELECT agent_id, tag FROM agent_tags").all<{ agent_id: string; tag: string }>(),
    env.DB
      .prepare("SELECT DISTINCT agent_id, type FROM jobs WHERE status IN ('queued', 'delivered') AND (origin LIKE 'schedule:%' OR origin = 'auto:rescan')")
      .all<{ agent_id: string; type: string }>(),
  ]);

  // Coalescing: while a scheduled job of this type is still in flight for an
  // agent (offline agents pile up otherwise), don't enqueue another.
  const inFlight = new Set(pending.results.map((p) => `${p.agent_id}|${p.type}`));
  const tagIndex = new Map<string, Set<string>>();
  for (const t of tags.results) {
    let set = tagIndex.get(t.tag);
    if (!set) tagIndex.set(t.tag, (set = new Set()));
    set.add(t.agent_id);
  }

  // Capability-gated job types are only scheduled for agents that report the
  // capability (docker socket / supported package manager).
  const capable = (agentId: string, jobType: string): boolean => {
    const agent = agents.results.find((a) => a.id === agentId);
    if (!agent) return false;
    let caps: Record<string, unknown>;
    try {
      caps = JSON.parse(agent.capabilities) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (jobType.startsWith("docker.")) return caps["docker"] === true;
    if (jobType.startsWith("updates.") || jobType.startsWith("cve.")) return caps["pkg"] === "apt" || caps["pkg"] === "dnf";
    return true;
  };

  const stmts: D1PreparedStatement[] = [];
  for (const schedule of due.results) {
    for (const agentId of expandTarget(schedule.target, agents.results, tagIndex)) {
      if (inFlight.has(`${agentId}|${schedule.job_type}`)) continue;
      if (!capable(agentId, schedule.job_type)) continue;
      stmts.push(
        env.DB
          .prepare(
            "INSERT INTO jobs (id, agent_id, type, params, status, origin, queued_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)",
          )
          .bind(jobId(), agentId, schedule.job_type, schedule.params, `schedule:${schedule.id}`, now),
      );
    }
    stmts.push(env.DB.prepare("UPDATE schedules SET next_due_at = ? WHERE id = ?").bind(now + schedule.interval_s, schedule.id));
  }
  if (stmts.length > 0) await env.DB.batch(stmts);
}

function expandTarget(target: string, agents: Array<{ id: string }>, tagIndex: Map<string, Set<string>>): string[] {
  if (target === "all") return agents.map((a) => a.id);
  if (target.startsWith("agent:")) {
    const id = target.slice("agent:".length);
    return agents.some((a) => a.id === id) ? [id] : [];
  }
  if (target.startsWith("tag:")) {
    const tagged = tagIndex.get(target.slice("tag:".length));
    if (!tagged) return [];
    return agents.filter((a) => tagged.has(a.id)).map((a) => a.id);
  }
  console.warn(JSON.stringify({ event: "unknown_schedule_target", target }));
  return [];
}

/** Nightly 03:00 UTC: retention pruning. (M5 adds 5-min downsampling + backup export.) */
// Agent-offline rule + critical reminders — docs-shepherd/02-Features/Alerting.md
async function evaluateOfflineAndReminders(env: Env, now: number): Promise<void> {
  const [settingsRow, agents, openAlerts] = await Promise.all([
    env.DB.prepare("SELECT value FROM settings WHERE key = 'alert.thresholds'").first<{ value: string }>(),
    env.DB
      .prepare("SELECT id, name, last_seen FROM agents WHERE status = 'active'")
      .all<{ id: string; name: string; last_seen: number | null }>(),
    loadOpenAlerts(env.DB),
  ]);
  const t = resolveThresholds(settingsRow?.value ?? null, []);

  const stmts: D1PreparedStatement[] = [];
  const notifications: Notification[] = [];

  for (const agent of agents.results) {
    // never-seen agents (fresh enrollments) don't count as offline
    const offline = agent.last_seen !== null && now - agent.last_seen > t.offline_min * 60;
    const conditions = offline
      ? [{
          rule: "agent_offline",
          subject: "",
          severity: "critical" as const,
          message: `no check-in for ${Math.floor((now - (agent.last_seen ?? now)) / 60)} min (threshold ${t.offline_min})`,
        }]
      : [];
    const r = reconcile(env.DB, agent.id, agent.name, ["agent_offline"], conditions, openAlerts.results, now);
    stmts.push(...r.stmts);
    notifications.push(...r.notifications);
  }

  const nameById = new Map(agents.results.map((a) => [a.id, a.name]));
  for (const a of dueReminders(openAlerts.results, t.remind_critical_h * 3600, now)) {
    stmts.push(env.DB.prepare("UPDATE alerts SET last_notified_at = ? WHERE id = ?").bind(now, a.id));
    notifications.push({
      kind: "reminder",
      severity: a.severity,
      agentId: a.agent_id,
      agentName: nameById.get(a.agent_id) ?? a.agent_id,
      message: `still firing since ${new Date(a.fired_at * 1000).toISOString()}: ${a.message}`,
    });
  }

  if (stmts.length > 0) await env.DB.batch(stmts);
  await dispatch(env, notifications);
}

export async function runNightly(env: Env): Promise<void> {
  const now = nowEpoch();
  const rawCutoff = now - METRICS_RAW_RETENTION_S;
  await env.DB.batch([
    // Fold raw samples older than 48 h into 5-min buckets before deleting them
    env.DB
      .prepare(
        `INSERT OR REPLACE INTO metrics_5m
         SELECT agent_id, (ts / 300) * 300,
                AVG(cpu_pct), MIN(cpu_pct), MAX(cpu_pct), AVG(cpu_steal), AVG(load1),
                MAX(mem_total), CAST(AVG(mem_used) AS INTEGER), CAST(AVG(mem_available) AS INTEGER),
                CAST(AVG(swap_used) AS INTEGER), AVG(worst_disk_pct), MAX(worst_disk_pct), COUNT(*)
         FROM metrics WHERE ts < ? GROUP BY agent_id, ts / 300`,
      )
      .bind(rawCutoff),
    env.DB.prepare("DELETE FROM metrics WHERE ts < ?").bind(rawCutoff),
    env.DB.prepare("DELETE FROM metrics_5m WHERE ts < ?").bind(now - METRICS_5M_RETENTION_S),
    env.DB.prepare("DELETE FROM container_events WHERE ts < ?").bind(now - CONTAINER_EVENTS_RETENTION_S),
    env.DB.prepare("DELETE FROM job_results_raw WHERE reported_at < ?").bind(now - JOB_LOG_RETENTION_S),
    env.DB
      .prepare(
        "DELETE FROM jobs WHERE status NOT IN ('queued', 'delivered') AND COALESCE(reported_at, queued_at) < ?",
      )
      .bind(now - JOB_LOG_RETENTION_S),
    env.DB.prepare("DELETE FROM alerts WHERE state = 'resolved' AND resolved_at < ?").bind(now - ALERTS_RETENTION_S),
    // container logs routinely contain secrets — 24 h only (D-019)
    env.DB.prepare("DELETE FROM job_results_raw WHERE type = 'docker.logs' AND reported_at < ?").bind(now - 86400),
    ...cveMaintenanceStmts(env.DB, now),
  ]);
}
