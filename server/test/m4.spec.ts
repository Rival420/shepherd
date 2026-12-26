// Milestone 4: alert engine lifecycle, offline rule, ack, settings, notify config.
import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const BASE = "http://shepherd.test";

async function enroll() {
  const tokenRes = await SELF.fetch(`${BASE}/api/v1/enroll-tokens`, { method: "POST", body: "{}" });
  const { token } = await tokenRes.json();
  const res = await SELF.fetch(`${BASE}/api/v1/enroll`, {
    method: "POST",
    body: JSON.stringify({ enroll_token: token, hostname: "vps-m4" }),
  });
  return res.json();
}

function metricsPayload(diskPct) {
  return {
    cpu: { percent: 10, per_core: [10], load: [0.1, 0.1, 0.1], steal: 0 },
    memory: { total: 1000, used: 100, available: 800, swap_total: 0, swap_used: 0 },
    disks: [{ mount: "/", fs: "ext4", total: 1000, used: diskPct * 10, used_pct: diskPct, inodes_pct: 5 }],
    disk_io: { read_bps: 0, write_bps: 0 },
    net: [],
    uptime_s: 10,
    top_procs: { cpu: [], mem: [] },
  };
}

function checkin(creds, results = []) {
  return SELF.fetch(`${BASE}/api/v1/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.agent_token}`, "X-Shepherd-Agent-Id": creds.agent_id },
    body: JSON.stringify({
      agent: { version: "0.1.0", hostname: "vps-m4", os: "ubuntu", kernel: "6.8", docker: false, pkg: "apt" },
      results,
    }),
  });
}

function metricsResult(diskPct) {
  return {
    job_id: `j_${Math.random().toString(36).slice(2)}`,
    type: "metrics.collect",
    status: "ok",
    started_at: new Date().toISOString(),
    duration_ms: 5,
    payload: metricsPayload(diskPct),
  };
}

async function openAlerts(agentId) {
  const { alerts } = await (await SELF.fetch(`${BASE}/api/v1/alerts?state=all`)).json();
  return alerts.filter((a) => a.agent_id === agentId);
}

describe("alert engine", () => {
  it("fires on disk critical, dedupes, and damps the resolve", async () => {
    const creds = await enroll();

    await checkin(creds, [metricsResult(96)]);
    let mine = await openAlerts(creds.agent_id);
    expect(mine).toHaveLength(1);
    expect(mine[0].rule).toBe("disk_high");
    expect(mine[0].severity).toBe("critical");
    expect(mine[0].state).toBe("firing");

    // still critical → same alert (dedup), no second row
    await checkin(creds, [metricsResult(97)]);
    mine = await openAlerts(creds.agent_id);
    expect(mine).toHaveLength(1);

    // condition clears → clearing window starts, alert still open (flap damping)
    await checkin(creds, [metricsResult(50)]);
    mine = await openAlerts(creds.agent_id);
    expect(mine).toHaveLength(1);
    expect(mine[0].state).toBe("firing");
    expect(mine[0].clearing_since).not.toBeNull();

    // re-firing within the window cancels the clearing
    await checkin(creds, [metricsResult(96)]);
    mine = await openAlerts(creds.agent_id);
    expect(mine[0].clearing_since).toBeNull();
  });

  it("resolves after the damping window elapses", async () => {
    const creds = await enroll();
    await checkin(creds, [metricsResult(96)]);
    // simulate a clearing window that started 6 minutes ago
    await checkin(creds, [metricsResult(40)]);
    await env.DB.prepare("UPDATE alerts SET clearing_since = clearing_since - 360 WHERE agent_id = ?")
      .bind(creds.agent_id)
      .run();
    await checkin(creds, [metricsResult(40)]);
    const mine = await openAlerts(creds.agent_id);
    expect(mine[0].state).toBe("resolved");
    expect(mine[0].resolved_at).not.toBeNull();
  });

  it("warning severity for disk between warn and crit", async () => {
    const creds = await enroll();
    await checkin(creds, [metricsResult(88)]);
    const mine = await openAlerts(creds.agent_id);
    expect(mine[0].severity).toBe("warning");
  });
});

describe("offline rule", () => {
  it("fires via the minute cron and clears on check-in", async () => {
    const creds = await enroll();
    await checkin(creds);
    await env.DB.prepare("UPDATE agents SET last_seen = last_seen - 600 WHERE id = ?").bind(creds.agent_id).run();

    const ctx = createExecutionContext();
    await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} }, env, ctx);
    await waitOnExecutionContext(ctx);

    let mine = await openAlerts(creds.agent_id);
    const offline = mine.find((a) => a.rule === "agent_offline");
    expect(offline?.state).toBe("firing");
    expect(offline?.severity).toBe("critical");

    // agent comes back → clearing starts on next check-in
    await checkin(creds);
    mine = await openAlerts(creds.agent_id);
    expect(mine.find((a) => a.rule === "agent_offline")?.clearing_since).not.toBeNull();
  });
});

describe("ack + settings", () => {
  it("acknowledges a firing alert", async () => {
    const creds = await enroll();
    await checkin(creds, [metricsResult(96)]);
    const [a] = await openAlerts(creds.agent_id);
    const res = await SELF.fetch(`${BASE}/api/v1/alerts/${a.id}/ack`, { method: "POST" });
    expect(res.status).toBe(200);
    const [after] = await openAlerts(creds.agent_id);
    expect(after.state).toBe("acknowledged");
  });

  it("stores and returns whitelisted settings; rejects others", async () => {
    const put = await SELF.fetch(`${BASE}/api/v1/settings`, {
      method: "PUT",
      body: JSON.stringify({ "alert.thresholds": { disk_crit_pct: 99 }, "notify.ntfy": { enabled: true, url: "https://ntfy.sh/x" } }),
    });
    expect(put.status).toBe(200);
    const { settings } = await (await SELF.fetch(`${BASE}/api/v1/settings`)).json();
    expect(settings["alert.thresholds"].disk_crit_pct).toBe(99);
    expect(settings["notify.ntfy"].url).toBe("https://ntfy.sh/x");

    const bad = await SELF.fetch(`${BASE}/api/v1/settings`, {
      method: "PUT",
      body: JSON.stringify({ evil_key: 1 }),
    });
    expect(bad.status).toBe(400);
  });

  it("custom thresholds change rule behavior", async () => {
    await SELF.fetch(`${BASE}/api/v1/settings`, {
      method: "PUT",
      body: JSON.stringify({ "alert.thresholds": { disk_warn_pct: 85, disk_crit_pct: 99 } }),
    });
    const creds = await enroll();
    await checkin(creds, [metricsResult(96)]); // would be critical at default 95, now warning
    const mine = await openAlerts(creds.agent_id);
    expect(mine[0].severity).toBe("warning");
    // reset for other tests
    await env.DB.prepare("DELETE FROM settings WHERE key = 'alert.thresholds'").run();
  });
});
