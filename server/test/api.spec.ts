// Enroll + check-in contract tests — happy paths and the edges that matter.
// Contract: docs-shepherd/01-Architecture/Communication-Protocol.md
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BASE = "http://shepherd.test";

const AGENT_INFO = {
  version: "0.1.0",
  hostname: "vps-test-01",
  os: "ubuntu 24.04",
  kernel: "6.8.0-45-generic",
  docker: false,
  pkg: "apt",
};

async function createEnrollToken(opts: Record<string, unknown> = {}): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/v1/enroll-tokens`, {
    method: "POST",
    body: JSON.stringify(opts),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function enroll(): Promise<{ agent_id: string; agent_token: string }> {
  const token = await createEnrollToken();
  const res = await SELF.fetch(`${BASE}/api/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ enroll_token: token, hostname: "vps-test-01" }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { agent_id: string; agent_token: string };
}

function checkin(creds: { agent_id: string; agent_token: string }, results: unknown[] = []) {
  return SELF.fetch(`${BASE}/api/v1/checkin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${creds.agent_token}`,
      "X-Shepherd-Agent-Id": creds.agent_id,
    },
    body: JSON.stringify({ agent: AGENT_INFO, results }),
  });
}

describe("enrollment", () => {
  it("exchanges a valid token for agent credentials", async () => {
    const creds = await enroll();
    expect(creds.agent_id).toMatch(/^a_/);
    expect(creds.agent_token).toMatch(/^shp_/);
  });

  it("rejects an unknown enrollment token", async () => {
    const res = await SELF.fetch(`${BASE}/api/v1/enroll`, {
      method: "POST",
      body: JSON.stringify({ enroll_token: "shpe_bogus", hostname: "x" }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects a used-up single-use token", async () => {
    const token = await createEnrollToken({ uses: 1 });
    const first = await SELF.fetch(`${BASE}/api/v1/enroll`, {
      method: "POST",
      body: JSON.stringify({ enroll_token: token, hostname: "a" }),
    });
    expect(first.status).toBe(201);
    const second = await SELF.fetch(`${BASE}/api/v1/enroll`, {
      method: "POST",
      body: JSON.stringify({ enroll_token: token, hostname: "b" }),
    });
    expect(second.status).toBe(401);
  });

  it("rejects malformed bodies", async () => {
    const res = await SELF.fetch(`${BASE}/api/v1/enroll`, { method: "POST", body: "not json" });
    expect(res.status).toBe(400);
  });
});

describe("check-in", () => {
  it("authenticates, updates the agent, and returns an empty job list", async () => {
    const creds = await enroll();
    const res = await checkin(creds);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobs: unknown[]; poll_interval_s: number };
    expect(body.jobs).toEqual([]);
    expect(body.poll_interval_s).toBe(30);

    const agents = await SELF.fetch(`${BASE}/api/v1/agents`);
    const list = (await agents.json()) as { agents: Array<{ id: string; last_seen: string | null; os: string }> };
    const me = list.agents.find((a) => a.id === creds.agent_id);
    expect(me?.last_seen).not.toBeNull();
    expect(me?.os).toBe("ubuntu 24.04");
  });

  it("rejects a bad token and a revoked agent id", async () => {
    const creds = await enroll();
    const bad = await checkin({ agent_id: creds.agent_id, agent_token: "shp_wrong" });
    expect(bad.status).toBe(401);
    const missing = await checkin({ agent_id: "a_NOPE", agent_token: creds.agent_token });
    expect(missing.status).toBe(401);
  });

  it("delivers an ad-hoc job with catalog timeout and report_now, then ingests its result exactly once", async () => {
    const creds = await enroll();

    const enqueue = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "agent.ping" }),
    });
    expect(enqueue.status).toBe(201);
    const { id: enqueuedJobId } = (await enqueue.json()) as { id: string };

    // First check-in: job delivered
    const first = await checkin(creds);
    const firstBody = (await first.json()) as { jobs: Array<{ id: string; type: string; timeout_s: number; report_now: boolean }> };
    expect(firstBody.jobs).toHaveLength(1);
    const job = firstBody.jobs[0];
    expect(job.id).toBe(enqueuedJobId);
    expect(job.type).toBe("agent.ping");
    expect(job.timeout_s).toBe(5);
    expect(job.report_now).toBe(true);

    // Second check-in: report the result; no jobs left
    const result = {
      job_id: job.id,
      type: "agent.ping",
      status: "ok",
      started_at: new Date().toISOString(),
      duration_ms: 3,
      payload: { pong: true },
    };
    const second = await checkin(creds, [result]);
    // (a new agent also gets its first cve.check — D-022)
    const again = ((await second.json()) as { jobs: Array<{ type: string }> }).jobs;
    expect(again.filter((j) => j.type !== "cve.check")).toEqual([]);

    // Job is done in history
    const history = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`);
    const { jobs } = (await history.json()) as { jobs: Array<{ id: string; status: string; reported_at: number }> };
    const done = jobs.find((j) => j.id === job.id);
    expect(done?.status).toBe("done");

    // Redelivered result (agent crash/spool replay) must not flip a settled job
    const replay = await checkin(creds, [{ ...result, status: "error", error: "replayed" }]);
    expect(replay.status).toBe(200);
    const after = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`);
    const { jobs: afterJobs } = (await after.json()) as { jobs: Array<{ id: string; status: string }> };
    expect(afterJobs.find((j) => j.id === job.id)?.status).toBe("done");
  });

  it("rejects unknown job types at enqueue time", async () => {
    const creds = await enroll();
    const res = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "shell.exec", params: { cmd: "rm -rf /" } }),
    });
    expect(res.status).toBe(400);
  });
});
