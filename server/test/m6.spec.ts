// Milestone 6: fleet operations — logs, image updates, reboot, auto patching.
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const BASE = "http://shepherd.test";

async function enroll(docker = true) {
  const tokenRes = await SELF.fetch(`${BASE}/api/v1/enroll-tokens`, { method: "POST", body: "{}" });
  const { token } = await tokenRes.json();
  const res = await SELF.fetch(`${BASE}/api/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ enroll_token: token, hostname: "vps-m6" }),
  });
  const creds = await res.json();
  await checkin(creds, [], docker);
  return creds;
}

function checkin(creds, results = [], docker = true) {
  return SELF.fetch(`${BASE}/api/v1/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.agent_token}`, "X-Shepherd-Agent-Id": creds.agent_id },
    body: JSON.stringify({
      agent: { version: "0.1.0", hostname: "vps-m6", os: "ubuntu", kernel: "6.8", docker, pkg: "apt" },
      results,
    }),
  });
}

function result(type, payload, jobIdStr = `j_${Math.random().toString(36).slice(2)}`) {
  return { job_id: jobIdStr, type, status: "ok", started_at: new Date().toISOString(), duration_ms: 5, payload };
}

const CHECKUPDATES_PAYLOAD = {
  containers: [
    { name: "web", image_ref: "nginx:alpine", local_digest: "sha256:aaa", remote_digest: "sha256:bbb", update_available: true },
    { name: "db", image_ref: "postgres:16", local_digest: "sha256:ccc", remote_digest: "sha256:ccc", update_available: false },
  ],
  skipped: 1,
};

const INSPECT_PAYLOAD = {
  docker_version: "28.0",
  system_df: { images_b: 0, containers_b: 0, volumes_b: 0, build_cache_b: 0 },
  containers: [
    { id: "c1", name: "web", image: "nginx:alpine", state: "running", health: "none", restart_count: 0, cpu_pct: 1, mem_used_b: 1, mem_limit_b: 10, ports: [], compose_project: "", started_at: "" },
    { id: "c2", name: "db", image: "postgres:16", state: "running", health: "none", restart_count: 0, cpu_pct: 1, mem_used_b: 1, mem_limit_b: 10, ports: [], compose_project: "", started_at: "" },
  ],
};

describe("enqueue validation (M6 job types)", () => {
  it("validates docker.logs / docker.update / system.reboot params", async () => {
    const creds = await enroll();
    const post = (body) => SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, { method: "POST", body: JSON.stringify(body) });

    expect((await post({ type: "docker.logs" })).status).toBe(400);
    expect((await post({ type: "docker.logs", params: { name: "web", tail: 9999 } })).status).toBe(400);
    expect((await post({ type: "docker.logs", params: { name: "web", tail: 200 } })).status).toBe(201);
    expect((await post({ type: "docker.update" })).status).toBe(400);
    expect((await post({ type: "docker.update", params: { name: "web" } })).status).toBe(201);
    expect((await post({ type: "system.reboot" })).status).toBe(201);
  });
});

describe("image updates", () => {
  it("ingests checkupdates, annotates containers, and counts on the fleet card", async () => {
    const creds = await enroll();
    await checkin(creds, [result("docker.inspect", INSPECT_PAYLOAD), result("docker.checkupdates", CHECKUPDATES_PAYLOAD)]);

    const containers = await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/containers`)).json();
    const web = containers.containers.find((c) => c.name === "web");
    const db = containers.containers.find((c) => c.name === "db");
    expect(web.image_update_available).toBe(true);
    expect(db.image_update_available).toBe(false);
    expect(containers.image_updates_checked_at).not.toBeNull();

    const fleet = await (await SELF.fetch(`${BASE}/api/v1/agents`)).json();
    const me = fleet.agents.find((a) => a.id === creds.agent_id);
    expect(me.image_updates_available).toBe(1);
  });
});

describe("auto security patching (D-017)", () => {
  const SEC_UPDATES = {
    package_manager: "apt",
    updates: [{ name: "openssl", current: "1", candidate: "2", security: true }],
    security_count: 1,
    total_count: 1,
    reboot_required: false,
  };

  async function autoJobs(creds) {
    const res = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs?limit=50`);
    return (await res.json()).jobs.filter((j) => j.origin === "auto:security");
  }

  it("enqueues a security-only apply when the flag is on, exactly once per day", async () => {
    const creds = await enroll();
    const patch = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}`, {
      method: "PATCH",
      body: JSON.stringify({ auto_security_updates: true }),
    });
    expect(patch.status).toBe(200);

    await checkin(creds, [result("updates.check", SEC_UPDATES)]);
    let jobs = await autoJobs(creds);
    expect(jobs).toHaveLength(1);
    expect(JSON.parse(jobs[0].params).mode).toBe("security");

    // same day, security still pending → no duplicate
    await checkin(creds, [result("updates.check", SEC_UPDATES)]);
    jobs = await autoJobs(creds);
    expect(jobs).toHaveLength(1);
  });

  it("does nothing when the flag is off or no security updates", async () => {
    const creds = await enroll();
    await checkin(creds, [result("updates.check", SEC_UPDATES)]);
    expect(await autoJobs(creds)).toHaveLength(0);

    await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}`, {
      method: "PATCH",
      body: JSON.stringify({ auto_security_updates: true }),
    });
    await checkin(creds, [result("updates.check", { ...SEC_UPDATES, security_count: 0, updates: [] })]);
    expect(await autoJobs(creds)).toHaveLength(0);
  });

  it("PATCH rejects empty bodies and unknown agents", async () => {
    const creds = await enroll();
    expect((await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}`, { method: "PATCH", body: "{}" })).status).toBe(400);
    expect((await SELF.fetch(`${BASE}/api/v1/agents/a_NOPE`, { method: "PATCH", body: JSON.stringify({ name: "x" }) })).status).toBe(404);
  });
});

describe("docker.logs retention (D-019)", () => {
  it("prunes docker.logs raw results after 24h, keeping others", async () => {
    const creds = await enroll();
    const now = Math.floor(Date.now() / 1000);
    const insert = (jobIdStr, type, ts) =>
      env.DB
        .prepare("INSERT INTO job_results_raw (job_id, agent_id, type, status, payload, reported_at) VALUES (?, ?, ?, 'ok', '{}', ?)")
        .bind(jobIdStr, creds.agent_id, type, ts)
        .run();
    await insert("j_logs_old", "docker.logs", now - 2 * 86400);
    await insert("j_logs_new", "docker.logs", now - 3600);
    await insert("j_ping_old", "agent.ping", now - 2 * 86400);

    const ctx = createExecutionContext();
    await worker.scheduled({ cron: "0 3 * * *", scheduledTime: Date.now(), noRetry() {} }, env, ctx);
    await waitOnExecutionContext(ctx);

    const left = await env.DB
      .prepare("SELECT job_id FROM job_results_raw WHERE agent_id = ? ORDER BY job_id")
      .bind(creds.agent_id)
      .all();
    const ids = left.results.map((r) => r.job_id);
    expect(ids).toContain("j_logs_new");
    expect(ids).toContain("j_ping_old"); // 14d retention still applies to others
    expect(ids).not.toContain("j_logs_old");
  });
});

describe("agent deletion", () => {
  it("removes the agent and all referencing rows; 404s afterwards", async () => {
    const creds = await enroll();
    await checkin(creds, [result("docker.inspect", INSPECT_PAYLOAD), result("updates.check", { package_manager: "apt", updates: [], security_count: 0, total_count: 0, reboot_required: false })]);

    const del = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}`, { method: "DELETE" });
    expect(del.status).toBe(200);

    expect((await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}`)).status).toBe(404);
    const fleet = await (await SELF.fetch(`${BASE}/api/v1/agents`)).json();
    expect(fleet.agents.some((a) => a.id === creds.agent_id)).toBe(false);

    for (const table of ["jobs", "containers_snapshot", "updates", "job_results_raw"]) {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE agent_id = ?`).bind(creds.agent_id).first();
      expect(row.n).toBe(0);
    }

    // revoked credentials can no longer check in
    expect((await checkin(creds)).status).toBe(401);
  });
});
