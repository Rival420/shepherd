// Milestone 2: docker.inspect ingest, event derivation, capability gating.
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const BASE = "http://shepherd.test";

function agentInfo(docker) {
  return { version: "0.1.0", hostname: "vps-m2", os: "debian 12", kernel: "6.1.0", docker, pkg: "apt" };
}

function dockerPayload(state, restartCount = 0) {
  return {
    docker_version: "27.1.1",
    system_df: { images_b: 1000, containers_b: 200, volumes_b: 300, build_cache_b: 0 },
    containers: [
      {
        id: "abc123", name: "web", image: "nginx:1.27", state, health: "none",
        restart_count: restartCount, started_at: "2026-08-06T10:00:00Z",
        cpu_pct: 1.5, mem_used_b: 1024, mem_limit_b: 4096, ports: ["0.0.0.0:80->80/tcp"], compose_project: "proxy",
      },
    ],
  };
}

async function enroll(docker = true) {
  const tokenRes = await SELF.fetch(`${BASE}/api/v1/enroll-tokens`, { method: "POST", body: "{}" });
  const { token } = await tokenRes.json();
  const res = await SELF.fetch(`${BASE}/api/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ enroll_token: token, hostname: "vps-m2" }),
  });
  const creds = await res.json();
  // first check-in reports capabilities
  await checkin(creds, [], docker);
  return creds;
}

function checkin(creds, results = [], docker = true) {
  return SELF.fetch(`${BASE}/api/v1/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.agent_token}`, "X-Shepherd-Agent-Id": creds.agent_id },
    body: JSON.stringify({ agent: agentInfo(docker), results }),
  });
}

function inspectResult(payload, jobId = `j_${Math.random().toString(36).slice(2)}`) {
  return { job_id: jobId, type: "docker.inspect", status: "ok", started_at: new Date().toISOString(), duration_ms: 500, payload };
}

async function runMinuteCron() {
  const ctx = createExecutionContext();
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} }, env, ctx);
  await waitOnExecutionContext(ctx);
}

describe("docker ingest", () => {
  it("stores containers, host info, and derives state-change + removal events", async () => {
    const creds = await enroll();
    await checkin(creds, [inspectResult(dockerPayload("running"))]);

    let res = await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/containers`)).json();
    expect(res.containers).toHaveLength(1);
    expect(res.containers[0]).toMatchObject({ name: "web", state: "running", compose_project: "proxy", ports: ["0.0.0.0:80->80/tcp"] });
    expect(res.host.docker_version).toBe("27.1.1");
    expect(res.host.system_df.images_b).toBe(1000);

    // state change running → exited
    await checkin(creds, [inspectResult(dockerPayload("exited"))]);
    // container disappears entirely
    await checkin(creds, [inspectResult({ ...dockerPayload("exited"), containers: [] })]);

    const events = await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/container-events`)).json();
    const transitions = events.events.map((e) => `${e.from_state}->${e.to_state}`);
    expect(transitions).toContain("running->exited");
    expect(transitions).toContain("exited->removed");

    res = await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/containers`)).json();
    expect(res.containers).toHaveLength(0);

    // fleet overview counts
    const fleet = await (await SELF.fetch(`${BASE}/api/v1/agents`)).json();
    const me = fleet.agents.find((a) => a.id === creds.agent_id);
    expect(me.containers_total).toBe(0);
  });
});

describe("capability-gated scheduling", () => {
  it("schedules docker.inspect only for docker-capable agents", async () => {
    const withDocker = await enroll(true);
    const withoutDocker = await enroll(false);
    await runMinuteCron();

    const typesFor = async (creds) => {
      const res = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`);
      return (await res.json()).jobs.filter((j) => j.origin.startsWith("schedule:")).map((j) => j.type);
    };
    expect(await typesFor(withDocker)).toContain("docker.inspect");
    expect(await typesFor(withoutDocker)).not.toContain("docker.inspect");
  });
});

describe("docker.restart", () => {
  it("requires a container name at enqueue time", async () => {
    const creds = await enroll();
    const bad = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "docker.restart" }),
    });
    expect(bad.status).toBe(400);

    const good = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "docker.restart", params: { name: "web" } }),
    });
    expect(good.status).toBe(201);
  });
});
