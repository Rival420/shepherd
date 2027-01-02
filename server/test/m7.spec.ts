// CVE warnings (D-022): ingest → severity/KEV lookup → alert → resolve.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cveConditions, cveMaintenanceStmts, parseSeverity, runCveTick } from "../src/cve/cve";
import { cvssScore } from "../src/cve/cvss";

const BASE = "http://shepherd.test";
const CRIT = "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H";
const LOW = "CVSS:3.1/AV:L/AC:H/PR:H/UI:R/S:U/C:L/I:N/A:N";

async function enroll() {
  const { token } = await (await SELF.fetch(`${BASE}/api/v1/enroll-tokens`, { method: "POST", body: "{}" })).json();
  const res = await SELF.fetch(`${BASE}/api/v1/enroll`, { method: "POST", body: JSON.stringify({ enroll_token: token, hostname: "vps-m7" }) });
  return res.json();
}

async function checkin(creds, results = [], version = "1.0.0") {
  const res = await SELF.fetch(`${BASE}/api/v1/checkin`, {
    method: "POST",
    headers: { Authorization: `Bearer ${creds.agent_token}`, "X-Shepherd-Agent-Id": creds.agent_id },
    body: JSON.stringify({ agent: { version, hostname: "vps-m7", os: "ubuntu", kernel: "6.8", docker: false, pkg: "apt" }, results }),
  });
  return res.json();
}

const result = (type, payload) => ({
  job_id: `j_${Math.random().toString(36).slice(2)}`, type, status: "ok", started_at: new Date().toISOString(), duration_ms: 1, payload,
});
const scan = (packages) => result("cve.check", { package_manager: "apt", packages });
const pkg = (name, cves) => ({ name, current: "1", fixed_version: "2", cves });
const cves = async (creds) => (await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}/cves`)).json();
const alerts = async (creds) =>
  (await env.DB.prepare("SELECT rule, subject, severity, state, message FROM alerts WHERE agent_id = ? ORDER BY subject").bind(creds.agent_id).all()).results;

/** scores: CVE id → vector (null = record without severity, missing = 404) */
function mockNetwork({ scores = {}, kev = null, osvStatus = 200 } = {}) {
  const calls = [];
  vi.stubGlobal("fetch", async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("known_exploited")) {
      return kev ? new Response(JSON.stringify({ vulnerabilities: kev.map((cveID) => ({ cveID })) })) : new Response("no", { status: 503 });
    }
    if (osvStatus !== 200) return new Response("down", { status: osvStatus });
    const v = scores[url.split("/").pop()];
    if (v === undefined) return new Response("{}", { status: 404 });
    if (v?.startsWith("ubuntu:")) return Response.json({ severity: [{ type: "Ubuntu", score: v.slice(7) }] });
    return Response.json({ severity: v ? [{ type: v.startsWith("CVSS:4") ? "CVSS_V4" : "CVSS_V3", score: v }] : [] });
  });
  return calls;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await env.DB.batch([env.DB.prepare("DELETE FROM cve_scans"), env.DB.prepare("DELETE FROM cve_info"), env.DB.prepare("DELETE FROM kev")]);
});

describe("cvssScore", () => {
  it("matches published scores", () => {
    expect(cvssScore(CRIT)).toBe(9.8);
    expect(cvssScore("CVSS:3.1/AV:L/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H")).toBe(9.3); // CVE-2025-32463
    expect(cvssScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H")).toBe(10); // CVE-2021-44228
    expect(cvssScore("CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H")).toBe(7.8);
    expect(cvssScore("CVSS:3.0/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N")).toBe(6.1);
    expect(cvssScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N")).toBe(0);
  });
  it("approximates v4 and rejects garbage", () => {
    expect(cvssScore("CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N")).toBeGreaterThanOrEqual(9);
    expect(cvssScore("CVSS:4.0/AV:L/AC:L/AT:N/PR:L/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N")).toBeLessThan(9);
    expect(cvssScore("AV:N/AC:L/Au:N/C:P/I:P/A:P")).toBeNull();
    expect(cvssScore("CVSS:3.1/nonsense")).toBeNull();
  });
});

describe("CVE warnings", () => {
  it("alerts on critical and known-exploited CVEs, ignores the rest", async () => {
    const creds = await enroll();
    await env.DB.prepare("INSERT INTO kev (cve) VALUES ('CVE-2025-1111')").run();
    mockNetwork({ scores: { "CVE-2025-1111": LOW, "CVE-2025-2222": null, "DEBIAN-CVE-2025-2222": CRIT, "CVE-2025-3333": LOW } });
    await checkin(creds, [
      scan([pkg("sudo", ["CVE-2025-1111", "CVE-2025-3333"]), pkg("openssl", ["CVE-2025-2222", "<img src=x>"]), pkg("curl", ["CVE-2025-3333"])]),
    ]);
    await runCveTick(env);

    expect(await cves(creds)).toMatchObject({
      total_count: 3, kev_count: 1, critical_count: 1, unscored_count: 0,
      notable: [
        { cve: "CVE-2025-1111", package: "sudo", kev: true, current: "1", fixed_version: "2" },
        { cve: "CVE-2025-2222", package: "openssl", kev: false, score: 9.8 },
      ],
    });
    expect(await alerts(creds)).toMatchObject([
      { rule: "cve_critical", subject: "openssl", severity: "critical", state: "firing" },
      { rule: "cve_kev", subject: "sudo", severity: "critical", state: "firing" },
    ]);
    const { agents } = await (await SELF.fetch(`${BASE}/api/v1/agents`)).json();
    expect(agents.find((a) => a.id === creds.agent_id)).toMatchObject({ cve_kev: 1, cve_critical: 1 });
  });

  it("alerts without a new scan when a CVE joins the KEV catalog", async () => {
    const creds = await enroll();
    mockNetwork({ scores: { "CVE-2025-4444": LOW } });
    await checkin(creds, [scan([pkg("sudo", ["CVE-2025-4444"])])]);
    await runCveTick(env);
    expect(await alerts(creds)).toEqual([]);

    mockNetwork({ kev: ["CVE-2025-4444", ...Array.from({ length: 1200 }, (_, i) => `CVE-2020-${10000 + i}`)] });
    await env.DB.prepare("UPDATE settings SET value = '0' WHERE key = 'kev.next_refresh_at'").run();
    await runCveTick(env);
    expect(await alerts(creds)).toMatchObject([{ rule: "cve_kev", subject: "sudo" }]);
  });

  it("keeps the KEV list when the feed is down or truncated", async () => {
    await env.DB.prepare("INSERT INTO kev (cve) VALUES ('CVE-2025-1111')").run();
    for (const kev of [null, ["CVE-2025-9999"]]) {
      const calls = mockNetwork({ kev });
      await env.DB.prepare("UPDATE settings SET value = '0' WHERE key = 'kev.next_refresh_at'").run();
      await runCveTick(env);
      expect(calls.length).toBe(2); // tried the mirror too
      expect((await env.DB.prepare("SELECT cve FROM kev").all()).results).toEqual([{ cve: "CVE-2025-1111" }]);
    }
  });

  it("retries severity lookups after an outage and stays within the request budget", async () => {
    const creds = await enroll();
    const ids = Array.from({ length: 40 }, (_, i) => `CVE-2025-${5000 + i}`);
    await checkin(creds, [scan([pkg("linux", ids)])]);

    mockNetwork({ osvStatus: 500 });
    await runCveTick(env);
    expect((await cves(creds)).unscored_count).toBe(40);

    const calls = mockNetwork({ scores: {} }); // worst case: two requests per CVE
    await runCveTick(env);
    expect(calls.length).toBeLessThanOrEqual(45);
    mockNetwork({ scores: { "CVE-2025-5039": CRIT } });
    await runCveTick(env);
    await runCveTick(env);
    // 14 had no record anywhere: reported as unrated, not as safe
    expect(await cves(creds)).toMatchObject({ unscored_count: 0, critical_count: 1, unrated_count: 39 });
  });

  it("does not let one agent's data block the others", async () => {
    const [bad, good] = [await enroll(), await enroll()];
    await checkin(bad, [scan([pkg("x".repeat(5000), ["CVE-2025-1", `CVE-2025-${"9".repeat(50)}`, "CVE-2025-6666"])])]);
    await env.DB.prepare("UPDATE cve_scans SET data = '{broken' WHERE agent_id = ?").bind(bad.agent_id).run();
    await env.DB.prepare("INSERT INTO kev (cve) VALUES ('CVE-2025-7777')").run();
    await checkin(good, [scan([pkg("sudo", ["CVE-2025-7777"])])]);

    // CVE-2025-6666 keeps failing on its own; the rest works
    const real = mockNetwork({ scores: { "CVE-2025-7777": LOW } });
    const ok = globalThis.fetch;
    vi.stubGlobal("fetch", (u) => (String(u).includes("6666") ? Promise.resolve(new Response("", { status: 400 })) : ok(u)));
    await runCveTick(env);

    expect(real.length).toBeGreaterThan(0);
    expect(await alerts(good)).toMatchObject([{ rule: "cve_kev", subject: "sudo" }]);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM cve_info WHERE checked_at IS NULL").first();
    expect(left.n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM cve_scans WHERE eval_pending = 1").first()).n).toBe(0);
  });

  it("falls back to Ubuntu's rating for CVEs without a score", async () => {
    const creds = await enroll();
    await checkin(creds, [scan([pkg("a", ["CVE-2025-1001"]), pkg("b", ["CVE-2025-1002"]), pkg("c", ["CVE-2025-1003"]), pkg("d", ["CVE-2025-1004"])])]);
    mockNetwork({
      scores: {
        "CVE-2025-1001": null, "UBUNTU-CVE-2025-1001": CRIT,
        "UBUNTU-CVE-2025-1002": "ubuntu:critical",
        "UBUNTU-CVE-2025-1003": "ubuntu:low",
        "CVE-2025-1004": null,
      },
    });
    await runCveTick(env);
    const res = await cves(creds);
    expect(res).toMatchObject({ critical_count: 2, unscored_count: 0, unrated_count: 1 });
    expect(res.notable.map((n) => [n.package, n.score, n.priority])).toEqual([["a", 9.8, null], ["b", null, "critical"]]);
    expect((await alerts(creds)).map((a) => a.subject)).toEqual(["a", "b"]);
  });

  it("reads severity from the tail of big records, but only the top-level one", () => {
    const enc = (o) => new TextEncoder().encode(JSON.stringify(o)).buffer;
    const severity = [{ type: "Ubuntu", score: "low" }];
    expect(parseSeverity(enc({ affected: ["x".repeat(9000)], severity }))).toEqual(severity);
    expect(parseSeverity(enc({ severity, affected: ["x".repeat(9000)] }))).toEqual(severity);
    expect(parseSeverity(enc({ affected: [{ severity }] }))).toEqual([]);
  });

  it("keeps a rate-limited CVE pending instead of calling it safe", async () => {
    const creds = await enroll();
    await checkin(creds, [scan([pkg("nginx", ["CVE-2025-1001", "CVE-2025-1002"])])]);
    mockNetwork({ scores: { "CVE-2025-1002": LOW } });
    const ok = globalThis.fetch;
    vi.stubGlobal("fetch", (u) => (String(u).includes("1001") ? Promise.resolve(new Response("", { status: 429 })) : ok(u)));
    await runCveTick(env);
    expect(await cves(creds)).toMatchObject({ unscored_count: 1, critical_count: 0 });

    mockNetwork({ scores: { "CVE-2025-1001": CRIT } });
    await runCveTick(env);
    expect(await cves(creds)).toMatchObject({ unscored_count: 0, critical_count: 1 });
  });

  it("bounds what a hostile scan can produce", async () => {
    const creds = await enroll();
    await env.DB.prepare("INSERT INTO kev (cve) VALUES ('CVE-2025-1111')").run();
    mockNetwork({ scores: {} });
    const many = (n) => scan(Array.from({ length: n }, (_, i) => pkg(`p${i}`, ["CVE-2025-1111", "CVE-2025-1111"])));
    await checkin(creds, [many(1001)]);
    expect((await cves(creds)).checked_at).toBeNull(); // rejected
    await checkin(creds, [many(900)]);
    await runCveTick(env);
    const res = await cves(creds);
    expect(res.kev_count).toBe(1);
    expect(res.notable.length).toBe(500);
    expect((await alerts(creds)).length).toBe(50);

    // Different packages move to the front: old alerts must stay open
    const reversed = Array.from({ length: 900 }, (_, i) => pkg(`p${899 - i}`, ["CVE-2025-1111"]));
    await checkin(creds, [scan(reversed)]);
    await runCveTick(env);
    const clearing = await env.DB.prepare("SELECT COUNT(*) AS n FROM alerts WHERE agent_id = ? AND clearing_since IS NOT NULL").bind(creds.agent_id).first();
    expect(clearing.n).toBe(0);
    expect((await alerts(creds)).length).toBe(50); // and rotating packages can't exceed the cap
  });

  it("resolves about 5 minutes after the package was updated", async () => {
    const creds = await enroll();
    await env.DB.prepare("INSERT INTO kev (cve) VALUES ('CVE-2025-1111')").run();
    mockNetwork({ scores: { "CVE-2025-1111": LOW } });
    await checkin(creds, [scan([pkg("sudo", ["CVE-2025-1111"])])]);
    await runCveTick(env);
    await checkin(creds, [scan([])]);
    await runCveTick(env);
    expect(await alerts(creds)).toMatchObject([{ state: "firing" }]);
    await env.DB.prepare("UPDATE alerts SET clearing_since = clearing_since - 301 WHERE agent_id = ?").bind(creds.agent_id).run();
    await runCveTick(env);
    expect(await alerts(creds)).toMatchObject([{ state: "resolved" }]);
    expect(await cves(creds)).toMatchObject({ total_count: 0, kev_count: 0, notable: [] });
  });

  it("rescans after an agent upgrade and after applying updates, without piling up", async () => {
    const creds = await enroll();
    await checkin(creds, [], "0.6.0");
    await checkin(creds, [], "0.6.0"); // drain
    await checkin(creds, [], "1.0.0");
    expect((await checkin(creds)).jobs.map((j) => j.type)).toEqual(["cve.check"]);
    expect((await checkin(creds)).jobs).toEqual([]);
    await checkin(creds, [result("updates.apply", { package_manager: "apt", mode: "all", upgraded_count: 1, reboot_required: false, output_tail: "" })]);
    expect((await checkin(creds)).jobs.map((j) => j.type).sort()).toEqual(["cve.check", "updates.check"]);
  });

  it("nightly drops unused CVEs and re-queues unscored ones", async () => {
    const creds = await enroll();
    await checkin(creds, [scan([pkg("sudo", ["CVE-2025-1111"])])]);
    await env.DB.prepare("INSERT INTO cve_info (cve, score, checked_at) VALUES ('CVE-2000-0001', 5, 1)").run();
    await env.DB.prepare("UPDATE cve_info SET checked_at = 1").run();
    await env.DB.batch(cveMaintenanceStmts(env.DB, Math.floor(Date.now() / 1000)));
    expect((await env.DB.prepare("SELECT cve, checked_at FROM cve_info").all()).results).toEqual([{ cve: "CVE-2025-1111", checked_at: null }]);
  });

  it("removing an agent removes its scan", async () => {
    const creds = await enroll();
    await checkin(creds, [scan([pkg("sudo", ["CVE-2025-1111"])])]);
    expect((await SELF.fetch(`${BASE}/api/v1/agents/${creds.agent_id}`, { method: "DELETE" })).status).toBe(200);
    expect(await env.DB.prepare("SELECT 1 FROM cve_scans WHERE agent_id = ?").bind(creds.agent_id).first()).toBeNull();
  });
});

it("shortens long CVE lists in alert messages", () => {
  const n = (i) => ({ cve: `CVE-2025-000${i}`, package: "linux", current: "1", fixed_version: "2", score: 9.8, priority: null, kev: false });
  expect(cveConditions([1, 2, 3, 4, 5].map(n))[0].message).toBe(
    "linux: pending update fixes critical CVE-2025-0001, CVE-2025-0002, CVE-2025-0003 and 2 more",
  );
});
