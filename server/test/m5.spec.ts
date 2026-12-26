// Milestone 5: nightly downsampling, merged range queries, job debug endpoint.
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const BASE = "http://shepherd.test";

async function enroll() {
  const tokenRes = await SELF.fetch(`${BASE}/api/v1/enroll-tokens`, { method: "POST", body: "{}" });
  const { token } = await tokenRes.json();
  const res = await SELF.fetch(`${BASE}/api/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ enroll_token: token, hostname: "vps-m5" }),
  });
  return res.json();
}

function checkin(creds, results = []) {
  return SELF.fetch(`${BASE}/api/v1/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.agent_token}`, "X-Shepherd-Agent-Id": creds.agent_id },
    body: JSON.stringify({
      agent: { version: "0.1.0", hostname: "vps-m5", os: "ubuntu", kernel: "6.8", docker: false, pkg: "apt" },
      results,
    }),
  });
}

async function runNightlyCron() {
  const ctx = createExecutionContext();
  await worker.scheduled({ cron: "0 3 * * *", scheduledTime: Date.now(), noRetry() {} }, env, ctx);
  await waitOnExecutionContext(ctx);
}

describe("downsampling", () => {
  it("folds >48h raw samples into 5-min buckets and prunes the raw rows", async () => {
    const creds = await enroll();
    const now = Math.floor(Date.now() / 1000);
    const old = Math.floor((now - 72 * 3600) / 300) * 300; // 3 days ago, bucket-aligned

    // two samples in the same 5-min bucket + one in the next
    const insert = (ts, cpu) =>
      env.DB
        .prepare(
          "INSERT INTO metrics (agent_id, ts, cpu_pct, cpu_steal, load1, mem_total, mem_used, mem_available, swap_used, worst_disk_pct, detail) VALUES (?, ?, ?, 0, 0, 1000, 500, 400, 0, 50, '{}')",
        )
        .bind(creds.agent_id, ts, cpu)
        .run();
    await insert(old, 20);
    await insert(old + 60, 40);
    await insert(old + 300, 80);

    await runNightlyCron();

    const buckets = await env.DB
      .prepare("SELECT ts, cpu_avg, cpu_min, cpu_max, samples FROM metrics_5m WHERE agent_id = ? ORDER BY ts")
      .bind(creds.agent_id)
      .all();
    expect(buckets.results).toHaveLength(2);
    expect(buckets.results[0].samples).toBe(2);
    expect(buckets.results[0].cpu_avg).toBe(30);
    expect(buckets.results[0].cpu_min).toBe(20);
    expect(buckets.results[0].cpu_max).toBe(40);

    const rawLeft = await env.DB
      .prepare("SELECT COUNT(*) AS n FROM metrics WHERE agent_id = ? AND ts < ?")
      .bind(creds.agent_id, now - 48 * 3600)
      .first();
    expect(rawLeft.n).toBe(0);
  });

  it("serves merged 30d ranges through the metrics endpoint", async () => {
    const creds = await enroll();
    const now = Math.floor(Date.now() / 1000);
    await env.DB
      .prepare(
        "INSERT INTO metrics_5m (agent_id, ts, cpu_avg, cpu_min, cpu_max, steal_avg, load1_avg, mem_total, mem_used_avg, mem_available_avg, swap_used_avg, disk_avg, disk_max, samples) VALUES (?, ?, 33, 30, 36, 0, 0, 1000, 500, 400, 0, 60, 65, 5)",
      )
      .bind(creds.agent_id, now - 5 * 24 * 3600)
      .run();
    // one fresh raw sample via a real check-in path
    const enqueue = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "metrics.collect" }),
    });
    const { id } = await enqueue.json();
    await checkin(creds);
    await checkin(creds, [
      {
        job_id: id,
        type: "metrics.collect",
        status: "ok",
        started_at: new Date().toISOString(),
        duration_ms: 5,
        payload: {
          cpu: { percent: 10, per_core: [10], load: [0, 0, 0], steal: 0 },
          memory: { total: 1000, used: 100, available: 800, swap_total: 0, swap_used: 0 },
          disks: [{ mount: "/", fs: "ext4", total: 100, used: 10, used_pct: 10, inodes_pct: 1 }],
          disk_io: { read_bps: 0, write_bps: 0 },
          net: [],
          uptime_s: 1,
          top_procs: { cpu: [], mem: [] },
        },
      },
    ]);

    const range = await (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/metrics?range=720h`)).json();
    expect(range.range_h).toBe(720);
    expect(range.points.length).toBe(2);
    expect(range.points[0].cpu_pct).toBe(33); // downsampled bucket mapped onto raw columns
    expect(range.points[1].cpu_pct).toBe(10); // fresh raw sample
  });
});

describe("job debug endpoint", () => {
  it("returns a job with its raw result payload", async () => {
    const creds = await enroll();
    const enqueue = await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/jobs`, {
      method: "POST",
      body: JSON.stringify({ type: "agent.ping" }),
    });
    const { id } = await enqueue.json();
    await checkin(creds);
    await checkin(creds, [
      { job_id: id, type: "agent.ping", status: "ok", started_at: new Date().toISOString(), duration_ms: 2, payload: { pong: true } },
    ]);

    const job = await (await SELF.fetch(`${BASE}/api/v1/jobs/${id}`)).json();
    expect(job.status).toBe("done");
    expect(job.raw.payload).toEqual({ pong: true });

    const missing = await SELF.fetch(`${BASE}/api/v1/jobs/j_NOPE`);
    expect(missing.status).toBe(404);
  });
});
