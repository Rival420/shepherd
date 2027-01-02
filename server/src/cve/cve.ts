// CVE warnings: ingest, severity + KEV lookups, alert evaluation —
// docs-shepherd/02-Features/CVE-Warnings.md (D-022).
//
// Check-in only stores the scan. Everything that needs the network or joins
// runs in the minute cron, in small bites that fit the free plan's limits.
import { loadOpenAlerts, reconcile, RESOLVE_DAMPING_S, type Notification } from "../alerts/engine";
import { dispatch } from "../alerts/notify";
import type { Condition } from "../alerts/rules";
import type { CveCheckResult, JobResult } from "../generated/schema";
import { nowEpoch } from "../lib/http";
import { cvssScore } from "./cvss";

export const CRITICAL_SCORE = 9;
// Scans come from agents, which may be compromised: bound everything they send.
const CVE_RE = /^CVE-\d{4}-\d{4,7}$/;
const MAX_CVES_PER_SCAN = 30_000; // counted per package; a years-old Debian kernel has about 10,000
const MAX_FIELD_LENGTH = 200;
const MAX_PACKAGES = 1_000;
const MAX_NOTABLE = 500;
const MAX_ALERTS_PER_AGENT = 50; // worst first

// Three OSV requests at most per CVE; the free plan allows 50 per invocation.
const LOOKUPS_PER_TICK = 14;
const OSV_VULN_URL = "https://api.osv.dev/v1/vulns/";

const KEV_URLS = [
  "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
  "https://raw.githubusercontent.com/cisagov/kev-data/develop/known_exploited_vulnerabilities.json",
];
const KEV_REFRESH_S = 12 * 3600;
const KEV_RETRY_S = 3600;
const KEV_MIN_ENTRIES = 1000; // the catalog only grows; less means a broken download

export interface NotableCve {
  cve: string;
  package: string;
  current: string;
  fixed_version: string;
  score: number | null;
  priority: string | null;
  kev: boolean;
}

export interface CveScanRow {
  total_count: number;
  kev_count: number;
  critical_count: number;
  unscored_count: number;
  unrated_count: number;
  notable: string;
  checked_at: number;
}

export function getCveScan(db: D1Database, agentId: string) {
  return db
    .prepare("SELECT total_count, kev_count, critical_count, unscored_count, unrated_count, notable, checked_at FROM cve_scans WHERE agent_id = ?")
    .bind(agentId)
    .first<CveScanRow>();
}

// ---- ingest (check-in) ----------------------------------------------------------

export function cveIngestStmts(db: D1Database, agentId: string, result: JobResult, now: number): D1PreparedStatement[] {
  if (result.type !== "cve.check" || result.status !== "ok" || !result.payload) return [];
  const payload = result.payload as unknown as CveCheckResult;
  if (!Array.isArray(payload.packages)) return [];

  const all = new Set<string>();
  const text = (v: unknown) => String(v ?? "").slice(0, MAX_FIELD_LENGTH);
  let entries = 0;
  const packages = new Map<string, { current: string; fixed_version: string; cves: Set<string> }>();
  for (const p of payload.packages) {
    if (typeof p?.name !== "string" || !Array.isArray(p.cves)) continue;
    const cves = p.cves.filter((c) => typeof c === "string" && CVE_RE.test(c));
    if (cves.length === 0) continue;
    const name = text(p.name);
    let entry = packages.get(name);
    if (!entry) packages.set(name, (entry = { current: text(p.current), fixed_version: text(p.fixed_version), cves: new Set() }));
    for (const c of cves) {
      all.add(c);
      entry.cves.add(c);
    }
    entries += cves.length;
    if (entries > MAX_CVES_PER_SCAN || packages.size > MAX_PACKAGES) {
      console.warn(JSON.stringify({ event: "cve_scan_too_large", agent: agentId }));
      return [];
    }
  }
  const data = { packages: [...packages].map(([name, p]) => ({ name, ...p, cves: [...p.cves] })) };
  return [
    db
      .prepare(
        `INSERT INTO cve_scans (agent_id, data, total_count, eval_pending, checked_at) VALUES (?, ?, ?, 1, ?)
         ON CONFLICT (agent_id) DO UPDATE SET data = excluded.data, total_count = excluded.total_count,
           eval_pending = 1, checked_at = excluded.checked_at`,
      )
      .bind(agentId, JSON.stringify(data), all.size, now),
    db.prepare("INSERT OR IGNORE INTO cve_info (cve) SELECT value FROM json_each(?)").bind(JSON.stringify([...all])),
  ];
}

// ---- minute cron ------------------------------------------------------------------

export async function runCveTick(env: Env): Promise<void> {
  const now = nowEpoch();
  await refreshKev(env, now);
  await lookUpSeverities(env, now);
  await evaluatePending(env, now);
}

async function refreshKev(env: Env, now: number): Promise<void> {
  const next = await env.DB.prepare("SELECT value FROM settings WHERE key = 'kev.next_refresh_at'").first<{ value: string }>();
  if (next && Number(next.value) > now) return;

  const ids = await fetchKevIds();
  const stmts = [
    env.DB
      .prepare(
        "INSERT INTO settings (key, value) VALUES ('kev.next_refresh_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .bind(String(now + (ids ? KEV_REFRESH_S : KEV_RETRY_S))),
  ];
  if (ids) {
    const list = JSON.stringify(ids);
    stmts.push(
      env.DB.prepare("INSERT OR IGNORE INTO kev (cve) SELECT value FROM json_each(?)").bind(list),
      env.DB.prepare("DELETE FROM kev WHERE cve NOT IN (SELECT value FROM json_each(?))").bind(list),
    );
  }
  const [, added, removed] = await env.DB.batch(stmts);
  if ((added?.meta.changes ?? 0) + (removed?.meta.changes ?? 0) > 0) await markAllForEvaluation(env);
}

async function fetchKevIds(): Promise<string[] | null> {
  for (const url of KEV_URLS) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // A regex instead of JSON.parse: 2 MB of text, one field needed, tight CPU budget.
      const ids = new Set<string>();
      for (const m of (await res.text()).matchAll(/"cveID"\s*:\s*"(CVE-\d{4}-\d{4,})"/g)) ids.add(m[1]);
      if (ids.size < KEV_MIN_ENTRIES) throw new Error(`only ${ids.size} entries`);
      return [...ids];
    } catch (err) {
      console.error(JSON.stringify({ event: "kev_refresh_failed", url, error: String(err) }));
    }
  }
  return null;
}

async function lookUpSeverities(env: Env, now: number): Promise<void> {
  const pending = await env.DB
    .prepare("SELECT cve FROM cve_info WHERE checked_at IS NULL ORDER BY rowid LIMIT ?")
    .bind(LOOKUPS_PER_TICK)
    .all<{ cve: string }>();
  if (pending.results.length === 0) return;

  const settled = await Promise.allSettled(pending.results.map((r) => fetchRating(r.cve)));
  const stmts: D1PreparedStatement[] = [];
  let foundCritical = false;
  settled.forEach((s, i) => {
    if (s.status === "rejected") {
      console.error(JSON.stringify({ event: "cve_lookup_failed", cve: pending.results[i].cve, error: String(s.reason) }));
      // Still pending (and still counted as such), but at the back of the queue:
      // a replaced row gets a new rowid. One failing id can't hold up the fleet.
      stmts.push(
        env.DB
          .prepare("INSERT OR REPLACE INTO cve_info (cve, score, priority) SELECT cve, score, priority FROM cve_info WHERE cve = ?")
          .bind(pending.results[i].cve),
      );
      return;
    }
    const { score, priority } = s.value;
    if ((score !== null && score >= CRITICAL_SCORE) || priority === "critical") foundCritical = true;
    stmts.push(
      env.DB
        .prepare("UPDATE cve_info SET score = COALESCE(?, score), priority = COALESCE(?, priority), checked_at = ? WHERE cve = ?")
        .bind(score, priority, now, pending.results[i].cve),
    );
  });
  if (stmts.length > 0) await env.DB.batch(stmts);
  // Re-evaluating is a join over every scan, so only when it can matter:
  // something critical turned up, or the queue just ran dry. (Not when only
  // failing lookups are left; those would trigger it every minute.)
  const progress = settled.some((s) => s.status === "fulfilled");
  if (foundCritical || (progress && pending.results.length < LOOKUPS_PER_TICK)) await markAllForEvaluation(env);
}

interface Rating {
  score: number | null; // CVSS
  priority: string | null; // Ubuntu's own rating, only when there is no CVSS score
}

/** The best available rating; both null when nobody has rated the CVE. Throws on failures worth retrying. */
async function fetchRating(cve: string): Promise<Rating> {
  let approximate: number | null = null;
  // Debian's copy usually has the NVD score. Ubuntu rates new CVEs weeks before
  // NVD does, but its records are large, so it is asked last.
  for (const id of [cve, `DEBIAN-${cve}`, `UBUNTU-${cve}`]) {
    if (approximate !== null && id.startsWith("UBUNTU-")) break;
    const res = await fetch(OSV_VULN_URL + id);
    if (res.status === 404 || res.status === 400) {
      await res.body?.cancel();
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const severity = parseSeverity(await res.arrayBuffer());
    const v3 = severity.filter((s) => s.type === "CVSS_V3").map((s) => cvssScore(s.score) ?? 0);
    if (v3.length > 0) return { score: Math.max(...v3), priority: null };
    const v4 = severity.find((s) => s.type === "CVSS_V4");
    if (v4) approximate ??= cvssScore(v4.score);
    const ubuntu = severity.find((s) => s.type === "Ubuntu");
    if (ubuntu && approximate === null) return { score: null, priority: String(ubuntu.score).slice(0, 20) };
  }
  return { score: approximate, priority: null };
}

/**
 * Top-level `severity` of an OSV record. Ubuntu kernel records are ~600 KB with
 * severity as the last key, so try the tail before parsing the whole thing.
 */
export function parseSeverity(body: ArrayBuffer): Array<{ type: string; score: string }> {
  const tail = new TextDecoder().decode(body.slice(Math.max(0, body.byteLength - 4096)));
  const m = /"severity"\s*:\s*(\[[^\]]*\])\s*}\s*$/.exec(tail);
  if (m) return JSON.parse(m[1]) as Array<{ type: string; score: string }>;
  const record = JSON.parse(new TextDecoder().decode(body)) as { severity?: Array<{ type: string; score: string }> };
  return record.severity ?? [];
}

async function markAllForEvaluation(env: Env): Promise<void> {
  await env.DB.prepare("UPDATE cve_scans SET eval_pending = 1 WHERE total_count > 0 AND eval_pending = 0").run();
}

async function evaluatePending(env: Env, now: number): Promise<void> {
  // Scans are daily, but a cleared alert should resolve after the usual 5 minutes.
  await env.DB
    .prepare(
      `UPDATE cve_scans SET eval_pending = 1 WHERE eval_pending = 0 AND agent_id IN
         (SELECT agent_id FROM alerts WHERE state != 'resolved' AND rule IN ('cve_kev', 'cve_critical') AND clearing_since <= ?)`,
    )
    .bind(now - RESOLVE_DAMPING_S)
    .run();

  const due = await env.DB
    .prepare(
      `SELECT s.agent_id, s.checked_at, a.name FROM cve_scans s JOIN agents a ON a.id = s.agent_id
       WHERE s.eval_pending = 1 AND a.status = 'active' LIMIT 10`,
    )
    .all<{ agent_id: string; checked_at: number; name: string }>();

  for (const agent of due.results) {
    try {
      await evaluateAgent(env, agent, now);
    } catch (err) {
      // One agent's bad data must not hold up the others; its next scan retries.
      console.error(JSON.stringify({ event: "cve_eval_failed", agent: agent.agent_id, error: String(err) }));
      await env.DB.prepare("UPDATE cve_scans SET eval_pending = 0 WHERE agent_id = ?").bind(agent.agent_id).run();
    }
  }
}

async function evaluateAgent(env: Env, agent: { agent_id: string; checked_at: number; name: string }, now: number): Promise<void> {
  const [rows, unscored, open] = await Promise.all([
    env.DB
      .prepare(
        `SELECT c.value AS cve, p.value ->> '$.name' AS package, p.value ->> '$.current' AS current,
                p.value ->> '$.fixed_version' AS fixed_version, i.score, i.priority, k.cve IS NOT NULL AS kev
         FROM cve_scans s, json_each(s.data, '$.packages') p, json_each(p.value, '$.cves') c
         LEFT JOIN cve_info i ON i.cve = c.value
         LEFT JOIN kev k ON k.cve = c.value
         WHERE s.agent_id = ? AND (k.cve IS NOT NULL OR i.score >= ? OR (i.score IS NULL AND i.priority = 'critical'))
         ORDER BY kev DESC, i.score DESC, c.value DESC LIMIT 5000`,
      )
      .bind(agent.agent_id, CRITICAL_SCORE)
      .all<Omit<NotableCve, "kev"> & { kev: number }>(),
    env.DB
      .prepare(
        // CROSS JOIN pins the plan to a lookup by cve; the planner otherwise
        // scans the whole pending queue for every CVE of the agent.
        `SELECT COUNT(DISTINCT c.value) FILTER (WHERE i.checked_at IS NULL) AS pending,
                COUNT(DISTINCT c.value) FILTER (WHERE i.checked_at IS NOT NULL) AS unrated
         FROM cve_scans s CROSS JOIN json_each(s.data, '$.packages') p CROSS JOIN json_each(p.value, '$.cves') c
         CROSS JOIN cve_info i ON i.cve = c.value
         WHERE s.agent_id = ? AND i.score IS NULL AND i.priority IS NULL`,
      )
      .bind(agent.agent_id)
      .first<{ pending: number; unrated: number }>(),
    loadOpenAlerts(env.DB, agent.agent_id),
  ]);
  const notable: NotableCve[] = rows.results.map((r) => ({ ...r, kev: r.kev === 1 }));
  const distinct = (list: NotableCve[]) => new Set(list.map((n) => n.cve)).size;

  // Open alerts count towards the cap but are never dropped by it: a missing
  // condition would report them as resolved.
  const openKeys = new Set(open.results.map((a) => `${a.rule}|${a.subject}`));
  const isOpen = (c: Condition) => openKeys.has(`${c.rule}|${c.subject}`);
  const all = cveConditions(notable);
  let room = MAX_ALERTS_PER_AGENT - all.filter(isOpen).length;
  const conditions = all.filter((c) => isOpen(c) || room-- > 0);

  const { stmts, notifications } = reconcile(
    env.DB,
    agent.agent_id,
    agent.name,
    ["cve_kev", "cve_critical"],
    conditions,
    open.results,
    now,
  );
  await env.DB.batch([
    ...stmts,
    env.DB
      .prepare(
        // checked_at guard: a scan that arrived meanwhile keeps its own evaluation
        `UPDATE cve_scans SET notable = ?, kev_count = ?, critical_count = ?, unscored_count = ?, unrated_count = ?, eval_pending = 0
         WHERE agent_id = ? AND checked_at = ?`,
      )
      .bind(
        JSON.stringify(notable.slice(0, MAX_NOTABLE)),
        distinct(notable.filter((n) => n.kev)),
        distinct(notable.filter(isCritical)),
        unscored?.pending ?? 0,
        unscored?.unrated ?? 0,
        agent.agent_id,
        agent.checked_at,
      ),
  ]);
  await dispatch(env, summarize(notifications));
}

const isCritical = (n: NotableCve) => (n.score ?? 0) >= CRITICAL_SCORE || (n.score === null && n.priority === "critical");

/** One alert per package. A package with both kinds only gets the KEV alert. */
export function cveConditions(notable: NotableCve[]): Condition[] {
  const byPackage = new Map<string, NotableCve[]>();
  for (const n of notable) {
    const list = byPackage.get(n.package);
    if (list) list.push(n);
    else byPackage.set(n.package, [n]);
  }

  return [...byPackage].map(([pkg, list]) => {
    const kev = list.filter((n) => n.kev);
    const shown = kev.length > 0 ? kev : list;
    const ids = shown.slice(0, 3).map((n) => n.cve).join(", ") + (shown.length > 3 ? ` and ${shown.length - 3} more` : "");
    return {
      rule: kev.length > 0 ? "cve_kev" : "cve_critical",
      subject: pkg,
      severity: "critical" as const,
      message:
        kev.length > 0
          ? `${pkg}: pending update fixes actively exploited ${ids} (CISA KEV)`
          : `${pkg}: pending update fixes critical ${ids}`,
    };
  });
}

/** A neglected box can fire for a dozen packages at once; send that as one message. */
function summarize(notifications: Notification[]): Notification[] {
  const out: Notification[] = [];
  for (const kind of ["fired", "resolved"] as const) {
    const list = notifications.filter((n) => n.kind === kind);
    if (list.length <= 3) {
      out.push(...list);
      continue;
    }
    const names = list.map((n) => n.message.split(":")[0]);
    const exploited = list.filter((n) => n.message.includes("(CISA KEV)")).length;
    out.push({
      ...list[0],
      message: `critical CVEs fixed by updates to ${list.length} packages${exploited > 0 ? `, ${exploited} with actively exploited CVEs` : ""}: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}`,
    });
  }
  return out;
}

// ---- nightly ------------------------------------------------------------------------

export function cveMaintenanceStmts(db: D1Database, now: number): D1PreparedStatement[] {
  return [
    db.prepare(
      `DELETE FROM cve_info WHERE cve NOT IN
         (SELECT c.value FROM cve_scans s, json_each(s.data, '$.packages') p, json_each(p.value, '$.cves') c)`,
    ),
    // Scores change: retry unscored CVEs daily, the rest monthly (old score kept meanwhile).
    db
      .prepare("UPDATE cve_info SET checked_at = NULL WHERE (score IS NULL AND checked_at < ?) OR checked_at < ?")
      .bind(now - 20 * 3600, now - 30 * 86400),
  ];
}
