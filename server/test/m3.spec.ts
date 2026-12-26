// Milestone 3: updates ingest, endpoint, fleet badge fields, apply validation,
// capability gating on package manager.
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const BASE = "http://shepherd.test";

async function enroll(pkg = "apt") {
  const tokenRes = await SELF.fetch(`${BASE}/api/v1/enroll-tokens`, { method: "POST", body: "{}" });
  const { token } = await tokenRes.json();
  const res = await SELF.fetch(`${BASE}/api/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ enroll_token: token, hostname: "vps-m3" }),
  });
  const creds = await res.json();
  await checkin(creds, [], pkg);
  return creds;
}

function checkin(creds, results = [], pkg = "apt") {
  return SELF.fetch(`${BASE}/api/v1/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.agent_token}`, "X-Shepherd-Agent-Id": creds.agent_id },
    body: JSON.stringify({
      agent: { version: "0.1.0", hostname: "vps-m3", os: "ubuntu 24.04", kernel: "6.8", docker: false, pkg },
      results,
    }),
  });
}

const UPDATES_PAYLOAD = {
  package_manager: "apt",
  updates: [
    { name: "openssl", current: "3.0.13-1", candidate: "3.0.13-2", security: true },
    { name: "curl", current: "8.5.0-1", candidate: "8.5.0-2", security: false },
  ],
  security_count: 1,
  total_count: 2,
  reboot_required: true,
};

describe("updates ingest", () => {
  it("stores the snapshot and serves it via endpoint + fleet badge fields", async () => {
    const creds = await enroll();
    await checkin(creds, [
      { job_id: "j_u1", type: "updates.check", status: "ok", started_at: new Date().toISOString(), duration_ms: 900, payload: UPDATES_PAYLOAD },
    ]);

    const snap = await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/updates`)).json();
    expect(snap.total_count).toBe(2);
    expect(snap.security_count).toBe(1);
    expect(snap.reboot_required).toBe(true);
    expect(snap.packages).toHaveLength(2);

    const fleet = await (await SELF.fetch(`${BASE}/api/v1/agents`)).json();
    const me = fleet.agents.find((a) => a.id === creds.agent_id);
    expect(me.updates_total).toBe(2);
    expect(me.updates_security).toBe(1);
    expect(me.reboot_required).toBe(1);
  });

  it("returns an empty snapshot before any check ran", async () => {
    const creds = await enroll();
    const snap = await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/updates`)).json();
    expect(snap.checked_at).toBeNull();
  });
});

describe("updates.apply", () => {
  it("validates mode at enqueue time", async () => {
    const creds = await enroll();
    const bad = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "updates.apply", params: { mode: "yolo" } }),
    });
    expect(bad.status).toBe(400);
    const good = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "updates.apply", params: { mode: "security" } }),
    });
    expect(good.status).toBe(201);
  });
});

describe("pkg capability gating", () => {
  it("skips updates.check for agents without a supported package manager", async () => {
    const noPkg = await enroll("none");
    const ctx = createExecutionContext();
    await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} }, env, ctx);
    await waitOnExecutionContext(ctx);

    const res = await SELF.fetch(`${BASE}/api/v1/agents/${noPkg.agent_id}/jobs`);
    const types = (await res.json()).jobs.filter((j) => j.origin.startsWith("schedule:")).map((j) => j.type);
    expect(types).not.toContain("updates.check");
    expect(types).toContain("metrics.collect");
  });
});
