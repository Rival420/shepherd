// POST /api/v1/checkin — the hot path. Contract:
// docs-shepherd/01-Architecture/Communication-Protocol.md
//
// Kept lean for the free-tier CPU budget: 3 reads + 1 atomic batch() write.
// Result ingest is idempotent (server dedupes on job_id: only jobs still in
// 'queued'/'delivered' accept a result; raw payloads INSERT OR REPLACE).
import type {
  CheckinRequest,
  CheckinResponse,
  DockerCheckupdatesResult,
  DockerInspectResult,
  JobResult,
  JobSpec,
  MetricsCollectResult,
  UpdatesCheckResult,
} from "../generated/schema";
import { cveIngestStmts } from "../cve/cve";
import { jobId } from "../lib/ids";
import type { Notification } from "../alerts/engine";
import { evaluateCheckin } from "../alerts/evaluate";
import { dispatch } from "../alerts/notify";
import { authenticateAgent } from "../auth/agent";
import { timeoutFor } from "../jobs/catalog";
import { apiError, json, nowEpoch, parseJson } from "../lib/http";
import {
  getContainerSnapshot,
  getSettingInt,
  getUpdates,
  prevContainerStates,
  queuedJobs,
  type AgentRow,
  type PrevContainerState,
  type UpdatesRow,
} from "../store/store";

const MAX_RESULTS_PER_CHECKIN = 100;
const MAX_JOBS_PER_CHECKIN = 10;

const RESULT_TO_JOB_STATUS: Record<JobResult["status"], string> = {
  ok: "done",
  error: "error",
  timeout: "timeout",
  unsupported: "unsupported",
};

const SKIP_RAW_FOR_OK = new Set(["metrics.collect", "docker.inspect", "cve.check"]);

export async function handleCheckin(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const agent = await authenticateAgent(request, env.DB);
  if (!agent) return apiError(401, "unauthorized", "invalid agent credentials");

  const body = await parseJson<CheckinRequest>(request);
  if (!body || typeof body.agent !== "object" || body.agent === null || !Array.isArray(body.results)) {
    return apiError(400, "bad_request", "expected { agent, results }");
  }
  if (body.results.length > MAX_RESULTS_PER_CHECKIN) {
    return apiError(400, "too_many_results", `at most ${MAX_RESULTS_PER_CHECKIN} results per check-in`);
  }

  const now = nowEpoch();
  const hasDockerResult = body.results.some((r) => r.type === "docker.inspect" && r.status === "ok" && r.payload);
  const hasUpdatesResult = body.results.some((r) => r.type === "updates.check" && r.status === "ok" && r.payload);
  const [pollInterval, queued, prevSnapshot, prevUpdates] = await Promise.all([
    getSettingInt(env.DB, "poll_interval_s", 30),
    queuedJobs(env.DB, agent.id, MAX_JOBS_PER_CHECKIN),
    hasDockerResult ? getContainerSnapshot(env.DB, agent.id) : Promise.resolve(null),
    hasUpdatesResult ? getUpdates(env.DB, agent.id) : Promise.resolve(null),
  ]);
  const prevContainers = prevContainerStates(prevSnapshot ?? null);

  const stmts: D1PreparedStatement[] = [updateAgentStmt(env.DB, agent, body, now)];

  for (const result of body.results) {
    if (typeof result.job_id !== "string" || !(result.status in RESULT_TO_JOB_STATUS)) continue;
    stmts.push(
      env.DB
        .prepare(
          "UPDATE jobs SET status = ?, reported_at = ?, result_error = ? WHERE id = ? AND agent_id = ? AND status IN ('queued', 'delivered')",
        )
        .bind(RESULT_TO_JOB_STATUS[result.status], now, result.error ?? null, result.job_id, agent.id),
    );

    // High-frequency ok results land in typed tables (metrics / containers_snapshot);
    // duplicating them into the raw log cost thousands of row-writes per day (D-015).
    if (!(result.status === "ok" && SKIP_RAW_FOR_OK.has(result.type))) {
      stmts.push(
        env.DB
          .prepare(
            "INSERT OR REPLACE INTO job_results_raw (job_id, agent_id, type, status, payload, reported_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .bind(result.job_id, agent.id, result.type, result.status, JSON.stringify(result.payload ?? null), now),
      );
    }

    const metricsStmt = metricsInsertStmt(env.DB, agent.id, result, now);
    if (metricsStmt) stmts.push(metricsStmt);

    if (result.type === "docker.inspect" && result.status === "ok" && result.payload) {
      stmts.push(...dockerIngestStmts(env.DB, agent.id, result, prevContainers, now));
    }

    const imageUpdatesStmt = imageUpdatesInsertStmt(env.DB, agent.id, result, now);
    if (imageUpdatesStmt) stmts.push(imageUpdatesStmt);

    const updatesStmt = updatesInsertStmt(env.DB, agent.id, result, prevUpdates ?? null, now);
    if (updatesStmt) stmts.push(updatesStmt);

    stmts.push(...cveIngestStmts(env.DB, agent.id, result, now));
  }

  // Auto security patching (D-017): opt-in, security-only, once per 24 h,
  // never while another apply is pending.
  const autoPatchStmt = await autoSecurityPatchStmt(env, agent, body.results, now);
  if (autoPatchStmt) stmts.push(autoPatchStmt);

  // Rescan right away when the answer just changed: updates were applied, or an
  // upgraded agent may support cve.check for the first time.
  const applied = body.results.some((r) => r.type === "updates.apply" && r.status === "ok");
  if (body.agent.pkg === "apt" || body.agent.pkg === "dnf") {
    if (applied) stmts.push(enqueueOnceStmt(env.DB, agent.id, "updates.check", now));
    if (applied || body.agent.version !== agent.agent_version) stmts.push(enqueueOnceStmt(env.DB, agent.id, "cve.check", now));
  }

  for (const job of queued.results) {
    stmts.push(
      env.DB.prepare("UPDATE jobs SET status = 'delivered', delivered_at = ? WHERE id = ?").bind(now, job.id),
    );
  }

  await env.DB.batch(stmts);

  // Alert evaluation runs after ingest so sustained-window queries see the new
  // sample; notification dispatch never blocks the agent's response.
  try {
    const { stmts: alertStmts, notifications } = await evaluateCheckin(
      env,
      agent,
      body.results,
      prevContainers,
      prevUpdates ?? null,
      now,
    );
    notifications.push(...(await autoPatchOutcomeNotifications(env, agent, body.results)));
    if (alertStmts.length > 0) await env.DB.batch(alertStmts);
    if (notifications.length > 0) ctx.waitUntil(dispatch(env, notifications));
  } catch (err) {
    console.error(JSON.stringify({ event: "alert_eval_failed", agent: agent.id, error: String(err) }));
  }

  const jobs: JobSpec[] = queued.results.map((job) => {
    const params = JSON.parse(job.params) as Record<string, unknown>;
    return {
      id: job.id,
      type: job.type,
      timeout_s: timeoutFor(job.type, params),
      // ad-hoc jobs want their result back immediately ("refresh now" UX)
      report_now: job.origin.startsWith("adhoc:"),
      params,
    };
  });

  const resp: CheckinResponse = { jobs, poll_interval_s: pollInterval };
  return json(resp);
}

function enqueueOnceStmt(db: D1Database, agentId: string, type: string, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO jobs (id, agent_id, type, params, status, origin, queued_at)
       SELECT ?1, ?2, ?3, '{}', 'queued', 'auto:rescan', ?4
       WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE agent_id = ?2 AND type = ?3 AND status = 'queued')`,
    )
    .bind(jobId(), agentId, type, now);
}

// Typed ingest: hot columns for graphs/overview, full payload in `detail`
// (docs-shepherd/03-Data-Model/Database-Schema.md). Malformed payloads are
// skipped — the raw copy in job_results_raw still allows debugging.
function metricsInsertStmt(db: D1Database, agentId: string, result: JobResult, now: number): D1PreparedStatement | null {
  if (result.type !== "metrics.collect" || result.status !== "ok" || !result.payload) return null;
  try {
    const m = result.payload as unknown as MetricsCollectResult;
    const worstDisk = Math.max(0, ...m.disks.map((d) => d.used_pct));
    return db
      .prepare(
        "INSERT OR REPLACE INTO metrics (agent_id, ts, cpu_pct, cpu_steal, load1, mem_total, mem_used, mem_available, swap_used, worst_disk_pct, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        agentId,
        now,
        num(m.cpu.percent),
        num(m.cpu.steal),
        num(m.cpu.load[0]),
        num(m.memory.total),
        num(m.memory.used),
        num(m.memory.available),
        num(m.memory.swap_used),
        num(worstDisk),
        JSON.stringify(result.payload),
      );
  } catch {
    return null;
  }
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function imageUpdatesInsertStmt(db: D1Database, agentId: string, result: JobResult, now: number): D1PreparedStatement | null {
  if (result.type !== "docker.checkupdates" || result.status !== "ok" || !result.payload) return null;
  try {
    const d = result.payload as unknown as DockerCheckupdatesResult;
    const available = d.containers.filter((c) => c.update_available).length;
    return db
      .prepare("INSERT OR REPLACE INTO image_updates (agent_id, updates_available, data, checked_at) VALUES (?, ?, ?, ?)")
      .bind(agentId, available, JSON.stringify(result.payload), now);
  } catch {
    return null;
  }
}

// D-017 guardrails: flag on, security updates present, no apply pending, and
// no auto-apply within the last 24 h.
async function autoSecurityPatchStmt(
  env: Env,
  agent: AgentRow,
  results: JobResult[],
  now: number,
): Promise<D1PreparedStatement | null> {
  if (agent.auto_security_updates !== 1) return null;
  const check = results.find((r) => r.type === "updates.check" && r.status === "ok" && r.payload);
  if (!check) return null;
  const security = num((check.payload as unknown as UpdatesCheckResult).security_count);
  if (security <= 0) return null;

  const blocker = await env.DB
    .prepare(
      "SELECT COUNT(*) AS n FROM jobs WHERE agent_id = ? AND type = 'updates.apply' AND (status IN ('queued', 'delivered') OR (origin = 'auto:security' AND queued_at > ?))",
    )
    .bind(agent.id, now - 86400)
    .first<{ n: number }>();
  if (!blocker || blocker.n > 0) return null;

  console.log(JSON.stringify({ event: "auto_security_patch_queued", agent: agent.id, security_count: security }));
  return env.DB
    .prepare(
      "INSERT INTO jobs (id, agent_id, type, params, status, origin, queued_at) VALUES (?, ?, 'updates.apply', ?, 'queued', 'auto:security', ?)",
    )
    .bind(jobId(), agent.id, JSON.stringify({ mode: "security" }), now);
}

// Completion notice for auto-applied patches (D-017): success and failure both.
async function autoPatchOutcomeNotifications(env: Env, agent: AgentRow, results: JobResult[]): Promise<Notification[]> {
  const applies = results.filter((r) => r.type === "updates.apply" && typeof r.job_id === "string");
  if (applies.length === 0) return [];
  const out: Notification[] = [];
  for (const result of applies) {
    const job = await env.DB
      .prepare("SELECT origin FROM jobs WHERE id = ? AND agent_id = ?")
      .bind(result.job_id, agent.id)
      .first<{ origin: string }>();
    if (job?.origin !== "auto:security") continue;
    out.push({
      kind: "info",
      severity: "warning",
      agentId: agent.id,
      agentName: agent.name,
      message:
        result.status === "ok"
          ? "auto security patch applied"
          : `auto security patch FAILED: ${result.error ?? result.status}`,
    });
  }
  return out;
}

// One snapshot row per agent (full payload as JSON, counts as columns) plus
// name-keyed state-change events (names survive recreations; ids don't) —
// docs-shepherd/02-Features/Docker-Monitoring.md, Decision-Log D-015.
function dockerIngestStmts(
  db: D1Database,
  agentId: string,
  result: JobResult,
  prev: PrevContainerState[],
  now: number,
): D1PreparedStatement[] {
  try {
    const d = result.payload as unknown as DockerInspectResult;
    if (!Array.isArray(d.containers)) return [];

    const total = d.containers.length;
    const running = d.containers.filter((c) => c.state === "running").length;
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          "INSERT OR REPLACE INTO containers_snapshot (agent_id, running, total, data, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(agentId, running, total, JSON.stringify(result.payload), now),
    ];

    const prevByName = new Map(prev.map((p) => [p.name, p.state]));
    const seen = new Set<string>();
    for (const c of d.containers) {
      if (typeof c.name !== "string") continue;
      seen.add(c.name);
      const prevState = prevByName.get(c.name);
      if (prevState !== undefined && prevState !== c.state) {
        stmts.push(eventStmt(db, agentId, c.name, prevState, String(c.state ?? "unknown"), now));
      }
    }
    for (const [name, state] of prevByName) {
      if (!seen.has(name)) stmts.push(eventStmt(db, agentId, name, state, "removed", now));
    }
    return stmts;
  } catch {
    return [];
  }
}

function updatesInsertStmt(
  db: D1Database,
  agentId: string,
  result: JobResult,
  prev: UpdatesRow | null,
  now: number,
): D1PreparedStatement | null {
  if (result.type !== "updates.check" || result.status !== "ok" || !result.payload) return null;
  try {
    const u = result.payload as unknown as UpdatesCheckResult;
    // "since" markers feed the day-scale alert rules (security stale / reboot pending)
    const securitySince = num(u.security_count) > 0 ? (prev?.security_since ?? now) : null;
    const rebootSince = u.reboot_required === true ? (prev?.reboot_since ?? now) : null;
    return db
      .prepare(
        "INSERT OR REPLACE INTO updates (agent_id, package_manager, total_count, security_count, reboot_required, packages, checked_at, security_since, reboot_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        agentId,
        String(u.package_manager ?? "unknown"),
        num(u.total_count),
        num(u.security_count),
        u.reboot_required === true ? 1 : 0,
        JSON.stringify(Array.isArray(u.updates) ? u.updates : []),
        now,
        securitySince,
        rebootSince,
      );
  } catch {
    return null;
  }
}

function eventStmt(db: D1Database, agentId: string, name: string, from: string, to: string, ts: number): D1PreparedStatement {
  return db
    .prepare("INSERT INTO container_events (agent_id, container_name, from_state, to_state, ts) VALUES (?, ?, ?, ?, ?)")
    .bind(agentId, name, from, to, ts);
}

function updateAgentStmt(db: D1Database, agent: AgentRow, body: CheckinRequest, now: number): D1PreparedStatement {
  const info = body.agent;
  const capabilities = JSON.stringify({ docker: info.docker === true, pkg: typeof info.pkg === "string" ? info.pkg : "none" });
  return db
    .prepare(
      "UPDATE agents SET last_seen = ?, hostname = ?, os = ?, kernel = ?, agent_version = ?, capabilities = ? WHERE id = ?",
    )
    .bind(
      now,
      typeof info.hostname === "string" ? info.hostname : agent.hostname,
      typeof info.os === "string" ? info.os : agent.os,
      typeof info.kernel === "string" ? info.kernel : agent.kernel,
      typeof info.version === "string" ? info.version : agent.agent_version,
      capabilities,
      agent.id,
    );
}
