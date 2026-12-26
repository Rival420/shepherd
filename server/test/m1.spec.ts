// Milestone 1: scheduler, metrics ingest, Access middleware.
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import { requireDashboardAuth } from "../src/auth/dashboard";

const BASE = "http://shepherd.test";

const AGENT_INFO = {
  version: "0.1.0",
  hostname: "vps-m1",
  os: "ubuntu 24.04",
  kernel: "6.8.0",
  docker: true,
  pkg: "apt",
};

const METRICS_PAYLOAD = {
  cpu: { percent: 42.5, per_core: [40, 45], load: [1.2, 0.8, 0.5], steal: 2.5 },
  memory: { total: 2048, used: 1024, available: 900, swap_total: 512, swap_used: 100 },
  disks: [
    { mount: "/", fs: "ext4", total: 10_000, used: 9_100, used_pct: 91.0, inodes_pct: 12.0 },
    { mount: "/data", fs: "ext4", total: 50_000, used: 10_000, used_pct: 20.0, inodes_pct: 3.0 },
  ],
  disk_io: { read_bps: 100, write_bps: 200 },
  net: [{ iface: "eth0", rx_bps: 10, tx_bps: 20, rx_bytes: 1000, tx_bytes: 2000 }],
  uptime_s: 3600,
  top_procs: { cpu: [{ pid: 1, name: "systemd", pct: 1.0 }], mem: [] },
};

async function enroll(): Promise<{ agent_id: string; agent_token: string }> {
  const tokenRes = await SELF.fetch(`${BASE}/api/v1/enroll-tokens`, { method: "POST", body: "{}" });
  const { token } = (await tokenRes.json()) as { token: string };
  const res = await SELF.fetch(`${BASE}/api/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ enroll_token: token, hostname: "vps-m1" }),
  });
  return (await res.json()) as { agent_id: string; agent_token: string };
}

function checkin(creds: { agent_id: string; agent_token: string }, results: unknown[] = []) {
  return SELF.fetch(`${BASE}/api/v1/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.agent_token}`, "X-Shepherd-Agent-Id": creds.agent_id },
    body: JSON.stringify({ agent: AGENT_INFO, results }),
  });
}

async function runMinuteCron() {
  const ctx = createExecutionContext();
  await worker.scheduled(
    { cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController,
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}

describe("scheduler", () => {
  it("expands due schedules into per-agent jobs and coalesces repeats", async () => {
    const creds = await enroll();
    await runMinuteCron();

    const jobs = async () => {
      const res = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`);
      return ((await res.json()) as { jobs: Array<{ type: string; status: string; origin: string }> }).jobs;
    };

    const first = await jobs();
    const scheduled = first.filter((j) => j.origin.startsWith("schedule:"));
    expect(scheduled.map((j) => j.type).sort()).toEqual(["agent.info", "metrics.collect"]);

    // Second tick a moment later: schedules are not due AND jobs are in flight → nothing new
    await runMinuteCron();
    expect((await jobs()).filter((j) => j.origin.startsWith("schedule:"))).toHaveLength(scheduled.length);
  });
});

describe("metrics ingest", () => {
  it("stores hot columns, serves the fleet snapshot, range query, and detail", async () => {
    const creds = await enroll();
    // Deliver a metrics result for an (ad-hoc) queued metrics job
    const enqueue = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "metrics.collect" }),
    });
    const { id: jobId } = (await enqueue.json()) as { id: string };
    await checkin(creds); // pick up the job (delivered)
    await checkin(creds, [
      {
        job_id: jobId,
        type: "metrics.collect",
        status: "ok",
        started_at: new Date().toISOString(),
        duration_ms: 50,
        payload: METRICS_PAYLOAD,
      },
    ]);

    const fleet = (await (await SELF.fetch(`${BASE}/api/v1/agents`)).json()) as {
      agents: Array<{ id: string; cpu_pct: number; worst_disk_pct: number; mem_total: number }>;
    };
    const me = fleet.agents.find((a) => a.id === creds.agent_id);
    expect(me?.cpu_pct).toBe(42.5);
    expect(me?.worst_disk_pct).toBe(91.0);
    expect(me?.mem_total).toBe(2048);

    const range = (await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/metrics?range=48h`)).json()) as {
      points: Array<{ cpu_pct: number; cpu_steal: number }>;
    };
    expect(range.points).toHaveLength(1);
    expect(range.points[0].cpu_steal).toBe(2.5);

    const detail = (await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}`)).json()) as {
      snapshot: { uptime_s: number; disks: unknown[] } | null;
    };
    expect(detail.snapshot?.uptime_s).toBe(3600);
    expect(detail.snapshot?.disks).toHaveLength(2);
  });

  it("ignores malformed metrics payloads without failing the check-in", async () => {
    const creds = await enroll();
    const res = await checkin(creds, [
      {
        job_id: "j_NOPE",
        type: "metrics.collect",
        status: "ok",
        started_at: new Date().toISOString(),
        duration_ms: 1,
        payload: { cpu: "not-an-object" },
      },
    ]);
    expect(res.status).toBe(200);
  });
});

describe("dashboard auth (unit)", () => {
  const req = (headers: Record<string, string> = {}) => new Request("http://x/api/v1/agents", { headers });
  const baseEnv = { ...env, DEV_DISABLE_ACCESS: undefined } as unknown as Env;

  it("fails closed when Access is not configured", async () => {
    const denied = await requireDashboardAuth(req(), { ...baseEnv, ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "" } as Env);
    expect(denied?.status).toBe(403);
  });

  it("rejects a missing JWT", async () => {
    const denied = await requireDashboardAuth(req(), {
      ...baseEnv,
      ACCESS_AUD: "aud123",
      ACCESS_TEAM_DOMAIN: "your-team.cloudflareaccess.com",
    } as Env);
    expect(denied?.status).toBe(403);
    expect(((await denied?.json()) as { error: { code: string } }).error.code).toBe("access_jwt_missing");
  });

  it("rejects a garbage JWT without needing the certs endpoint", async () => {
    const denied = await requireDashboardAuth(req({ "Cf-Access-Jwt-Assertion": "not.a.jwt" }), {
      ...baseEnv,
      ACCESS_AUD: "aud123",
      ACCESS_TEAM_DOMAIN: "your-team.cloudflareaccess.com",
    } as Env);
    expect(denied?.status).toBe(403);
    expect(((await denied?.json()) as { error: { code: string } }).error.code).toBe("access_jwt_invalid");
  });

  it("passes with the dev bypass", async () => {
    expect(await requireDashboardAuth(req(), { ...env, DEV_DISABLE_ACCESS: "true" } as Env)).toBeNull();
  });
});
