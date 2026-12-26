// Dashboard-realm endpoints (Milestone 0 subset) —
// docs-shepherd/03-Data-Model/API-Reference.md
import { getCveScan } from "../cve/cve";
import { isKnownJobType } from "../jobs/catalog";
import { newToken, sha256Hex } from "../lib/crypto";
import { apiError, json, nowEpoch, parseJson } from "../lib/http";
import { jobId } from "../lib/ids";
import type { DockerCheckupdatesResult, DockerInspectResult } from "../generated/schema";
import {
  deleteAgent,
  getAgentById,
  getContainerSnapshot,
  getImageUpdates,
  getJobWithRaw,
  getUpdates,
  latestMetricDetail,
  listAgents,
  listContainerEvents,
  listJobs,
  metricsRange,
} from "../store/store";

const DEFAULT_ENROLL_TTL_S = 3600;
const DEFAULT_ENROLL_USES = 1;

/** POST /api/v1/enroll-tokens */
export async function handleCreateEnrollToken(request: Request, env: Env): Promise<Response> {
  const body = (await parseJson<{ expires_in_s?: number; uses?: number }>(request)) ?? {};
  const ttl = typeof body.expires_in_s === "number" && body.expires_in_s > 0 ? body.expires_in_s : DEFAULT_ENROLL_TTL_S;
  const uses = typeof body.uses === "number" && body.uses > 0 ? Math.floor(body.uses) : DEFAULT_ENROLL_USES;

  const now = nowEpoch();
  const token = newToken("shpe");
  await env.DB
    .prepare("INSERT INTO enroll_tokens (token_hash, uses_left, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), uses, now + ttl, now)
    .run();

  // The plaintext token is returned exactly once and never stored.
  return json({ token, expires_at: new Date((now + ttl) * 1000).toISOString(), uses_left: uses }, 201);
}

/** GET /api/v1/agents — fleet overview with latest-metrics snapshot */
export async function handleListAgents(_request: Request, env: Env): Promise<Response> {
  const { results } = await listAgents(env.DB);
  return json({
    agents: results.map((a) => ({
      ...a,
      capabilities: JSON.parse(a.capabilities) as Record<string, unknown>,
      last_seen: a.last_seen === null ? null : new Date(a.last_seen * 1000).toISOString(),
      created_at: new Date(a.created_at * 1000).toISOString(),
    })),
  });
}

/** GET /api/v1/agents/{id} — detail incl. full latest metrics payload */
export async function handleAgentDetail(_request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");
  const latest = await latestMetricDetail(env.DB, agent.id);
  const { token_hash: _hash, ...rest } = agent;
  return json({
    ...rest,
    capabilities: JSON.parse(agent.capabilities) as Record<string, unknown>,
    last_seen: agent.last_seen === null ? null : new Date(agent.last_seen * 1000).toISOString(),
    created_at: new Date(agent.created_at * 1000).toISOString(),
    snapshot: latest ? { ts: latest.ts, ...(JSON.parse(latest.detail) as Record<string, unknown>) } : null,
  });
}

/** DELETE /api/v1/agents/{id} — revoke the token and remove all agent data */
export async function handleDeleteAgent(_request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");
  await deleteAgent(env.DB, agent.id);
  return json({ ok: true, deleted: agent.id });
}

/** PATCH /api/v1/agents/{id} — rename / auto-patch flag */
export async function handlePatchAgent(request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");
  const body = await parseJson<{ name?: string; auto_security_updates?: boolean }>(request);
  if (!body) return apiError(400, "bad_request", "expected a JSON object");

  const stmts: D1PreparedStatement[] = [];
  if (typeof body.name === "string" && body.name.trim() !== "") {
    stmts.push(env.DB.prepare("UPDATE agents SET name = ? WHERE id = ?").bind(body.name.trim(), agent.id));
  }
  if (typeof body.auto_security_updates === "boolean") {
    stmts.push(
      env.DB
        .prepare("UPDATE agents SET auto_security_updates = ? WHERE id = ?")
        .bind(body.auto_security_updates ? 1 : 0, agent.id),
    );
  }
  if (stmts.length === 0) return apiError(400, "bad_request", "nothing to update (name, auto_security_updates)");
  await env.DB.batch(stmts);
  return json({ ok: true });
}

/** GET /api/v1/agents/{id}/containers — current containers + Docker host info + image updates */
export async function handleContainers(_request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");

  const [snapshot, imageUpdates] = await Promise.all([
    getContainerSnapshot(env.DB, agent.id),
    getImageUpdates(env.DB, agent.id),
  ]);
  if (!snapshot) return json({ host: null, containers: [] });

  const updateByName = new Map<string, { remote_digest: string }>();
  if (imageUpdates) {
    try {
      const iu = JSON.parse(imageUpdates.data) as DockerCheckupdatesResult;
      for (const c of iu.containers) if (c.update_available) updateByName.set(c.name, { remote_digest: c.remote_digest });
    } catch {
      // ignore malformed stored payload
    }
  }

  try {
    const d = JSON.parse(snapshot.data) as DockerInspectResult;
    return json({
      host: { docker_version: d.docker_version, system_df: d.system_df, sampled_at: snapshot.updated_at },
      // field names kept identical to the pre-D-015 per-row shape for the dashboard
      containers: [...d.containers]
        .sort((a, b) => (a.compose_project ?? "").localeCompare(b.compose_project ?? "") || a.name.localeCompare(b.name))
        .map((c) => ({
          container_id: c.id,
          name: c.name,
          image: c.image,
          state: c.state,
          health: c.health,
          restart_count: c.restart_count,
          cpu_pct: c.cpu_pct,
          mem_used: c.mem_used_b,
          mem_limit: c.mem_limit_b,
          ports: c.ports,
          compose_project: c.compose_project,
          started_at: c.started_at,
          updated_at: snapshot.updated_at,
          image_update_available: updateByName.has(c.name),
        })),
      image_updates_checked_at: imageUpdates ? imageUpdates.checked_at : null,
    });
  } catch {
    return json({ host: null, containers: [] });
  }
}

/** GET /api/v1/alerts?state=open|all */
export async function handleListAlerts(request: Request, env: Env): Promise<Response> {
  const state = new URL(request.url).searchParams.get("state") ?? "open";
  const where = state === "all" ? "1=1" : "al.state != 'resolved'";
  const { results } = await env.DB
    .prepare(
      `SELECT al.*, a.name AS agent_name FROM alerts al JOIN agents a ON a.id = al.agent_id
       WHERE ${where} ORDER BY al.state != 'resolved' DESC, al.fired_at DESC LIMIT 200`,
    )
    .all<Record<string, unknown>>();
  return json({ alerts: results });
}

/** POST /api/v1/alerts/{id}/ack */
export async function handleAckAlert(_request: Request, env: Env, alertIdParam: string): Promise<Response> {
  const res = await env.DB
    .prepare("UPDATE alerts SET state = 'acknowledged', acked_at = ? WHERE id = ? AND state = 'firing'")
    .bind(nowEpoch(), alertIdParam)
    .run();
  if (res.meta.changes === 0) return apiError(404, "not_found", "no firing alert with that id");
  return json({ ok: true });
}

// Settings exposed to the dashboard — a deliberate whitelist, not the whole table
const SETTINGS_KEYS = ["poll_interval_s", "alert.thresholds", "notify.ntfy", "notify.webhook", "notify.email"];

/** GET /api/v1/settings */
export async function handleGetSettings(_request: Request, env: Env): Promise<Response> {
  const { results } = await env.DB
    .prepare(`SELECT key, value FROM settings WHERE key IN (${SETTINGS_KEYS.map(() => "?").join(",")})`)
    .bind(...SETTINGS_KEYS)
    .all<{ key: string; value: string }>();
  const out: Record<string, unknown> = {};
  for (const row of results) {
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      out[row.key] = row.value;
    }
  }
  return json({ settings: out });
}

/** PUT /api/v1/settings — upsert whitelisted keys */
export async function handlePutSettings(request: Request, env: Env): Promise<Response> {
  const body = await parseJson<Record<string, unknown>>(request);
  if (!body) return apiError(400, "bad_request", "expected a JSON object of settings");
  const entries = Object.entries(body).filter(([k]) => SETTINGS_KEYS.includes(k));
  if (entries.length === 0) return apiError(400, "bad_request", `no whitelisted keys (${SETTINGS_KEYS.join(", ")})`);
  await env.DB.batch(
    entries.map(([k, v]) =>
      env.DB
        .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(k, typeof v === "string" ? v : JSON.stringify(v)),
    ),
  );
  return json({ ok: true, updated: entries.map(([k]) => k) });
}

/** GET /api/v1/agents/{id}/cves — critical / known-exploited CVEs that pending updates fix */
export async function handleAgentCves(_request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");
  const row = await getCveScan(env.DB, agent.id);
  if (!row) return json({ checked_at: null, notable: [] });
  return json({
    ...row,
    notable: JSON.parse(row.notable) as unknown[],
    checked_at: new Date(row.checked_at * 1000).toISOString(),
  });
}

/** GET /api/v1/agents/{id}/updates — pending OS updates snapshot */
export async function handleUpdates(_request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");
  const row = await getUpdates(env.DB, agent.id);
  if (!row) return json({ checked_at: null, packages: [] });
  return json({
    package_manager: row.package_manager,
    total_count: row.total_count,
    security_count: row.security_count,
    reboot_required: row.reboot_required === 1,
    packages: JSON.parse(row.packages) as unknown[],
    checked_at: new Date(row.checked_at * 1000).toISOString(),
  });
}

/** GET /api/v1/agents/{id}/container-events — 7-day state timeline */
export async function handleContainerEvents(request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");
  const hoursParam = new URL(request.url).searchParams.get("hours");
  const hours = Math.min(Number.parseInt(hoursParam ?? "168", 10) || 168, 168);
  const { results } = await listContainerEvents(env.DB, agent.id, nowEpoch() - hours * 3600);
  return json({ events: results });
}

const MAX_RANGE_H = 30 * 24; // metrics_5m retention

/** GET /api/v1/agents/{id}/metrics?range=48h|168h|720h */
export async function handleAgentMetrics(request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");

  const rangeParam = new URL(request.url).searchParams.get("range") ?? "48h";
  const match = /^(\d{1,3})h$/.exec(rangeParam);
  const hours = Math.min(match ? Number.parseInt(match[1], 10) : 48, MAX_RANGE_H);

  const { results } = await metricsRange(env.DB, agent.id, nowEpoch() - hours * 3600);
  return json({ range_h: hours, points: results });
}

/** GET /api/v1/jobs/{id} — single job incl. raw result payload (debug view) */
export async function handleJobDetail(_request: Request, env: Env, jobIdParam: string): Promise<Response> {
  const row = await getJobWithRaw(env.DB, jobIdParam);
  if (!row) return apiError(404, "not_found", "no such job");
  const { raw_payload, raw_status, ...job } = row;
  let payload: unknown = null;
  try {
    payload = raw_payload ? JSON.parse(raw_payload) : null;
  } catch {
    payload = raw_payload;
  }
  return json({ ...job, params: JSON.parse(job.params) as unknown, raw: { status: raw_status, payload } });
}

/** POST /api/v1/agents/{id}/jobs — enqueue an ad-hoc job */
export async function handleEnqueueJob(request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");

  const body = await parseJson<{ type?: string; params?: Record<string, unknown> }>(request);
  if (!body || typeof body.type !== "string") return apiError(400, "bad_request", "expected { type, params? }");
  if (!isKnownJobType(body.type)) return apiError(400, "unknown_job_type", `job type not in catalog: ${body.type}`);
  if (body.type === "docker.restart" && (typeof body.params?.name !== "string" || body.params.name === "")) {
    return apiError(400, "bad_params", "docker.restart requires params.name (container name)");
  }
  if (body.type === "updates.apply" && body.params?.mode !== "all" && body.params?.mode !== "security") {
    return apiError(400, "bad_params", "updates.apply requires params.mode: 'all' | 'security'");
  }
  if ((body.type === "docker.logs" || body.type === "docker.update") && (typeof body.params?.name !== "string" || body.params.name === "")) {
    return apiError(400, "bad_params", `${body.type} requires params.name (container name)`);
  }
  if (body.type === "docker.logs" && body.params?.tail !== undefined) {
    const tail = body.params.tail;
    if (typeof tail !== "number" || tail < 1 || tail > 1000) {
      return apiError(400, "bad_params", "docker.logs params.tail must be 1..1000");
    }
  }

  const id = jobId();
  const now = nowEpoch();
  await env.DB
    .prepare("INSERT INTO jobs (id, agent_id, type, params, status, origin, queued_at) VALUES (?, ?, ?, ?, 'queued', 'adhoc:admin', ?)")
    .bind(id, agent.id, body.type, JSON.stringify(body.params ?? {}), now)
    .run();

  return json({ id, agent_id: agent.id, type: body.type, status: "queued" }, 201);
}

/** GET /api/v1/agents/{id}/jobs — job history */
export async function handleListJobs(request: Request, env: Env, agentIdParam: string): Promise<Response> {
  const agent = await getAgentById(env.DB, agentIdParam);
  if (!agent) return apiError(404, "not_found", "no such agent");

  const url = new URL(request.url);
  const limit = Math.min(Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50, 200);
  const { results } = await listJobs(env.DB, agent.id, limit);
  return json({ jobs: results });
}
