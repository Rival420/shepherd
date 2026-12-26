// Shepherd dashboard v1 — vanilla JS, hash routing, self-contained SVG charts.
// Views: docs-shepherd/02-Features/Monitoring-Metrics.md → "Dashboard views".
"use strict";

const app = document.getElementById("app");
const OFFLINE_AFTER_S = 90; // ~3 poll intervals
let refreshTimer = null;

// ---------- helpers ----------

async function api(path, opts = {}) {
  const res = await fetch(`/api/v1${path}`, opts);
  if (!res.ok) {
    let msg = `${res.status}`;
    try { msg = (await res.json()).error.message; } catch {}
    throw new Error(msg);
  }
  return res.json();
}

// Agents are untrusted: a hacked VPS controls every value it reports, including
// "numbers". Anything from the API goes through esc() or real number formatting.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function ago(iso) {
  if (!iso) return "never";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return `${Math.round(s)}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function fmtBytes(n) {
  if (n == null) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtUptime(s) {
  if (!s) return "—";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${Math.floor((s % 3600) / 60)}m`;
}

function meter(label, pct, text) {
  const cls = pct >= 95 ? "crit" : pct >= 85 ? "warn" : "";
  const width = Math.min(100, Math.max(0, pct ?? 0));
  return `<div class="meter">
    <span class="label">${label}</span>
    <span class="bar ${cls}"><i style="width:${width}%"></i></span>
    <span class="val">${text ?? (pct == null ? "—" : pct.toFixed(0) + "%")}</span>
  </div>`;
}

function onlineState(agent) {
  if (!agent.last_seen) return "never";
  return (Date.now() - new Date(agent.last_seen).getTime()) / 1000 < OFFLINE_AFTER_S ? "on" : "off";
}

// ---------- SVG chart ----------
// series: [{points: [[ts, value], ...], color}]; yMax null = autoscale.
function chart(series, { yMax = null, unit = "%" } = {}) {
  const W = 640, H = 150, PL = 34, PR = 6, PT = 8, PB = 18;
  const all = series.flatMap((s) => s.points);
  const longest = Math.max(...series.map((s) => s.points.length), 0);
  if (longest < 2) return `<p class="muted" style="height:150px;display:grid;place-items:center;margin:0">not enough data yet</p>`;

  const t0 = Math.min(...all.map((p) => p[0]));
  const t1 = Math.max(...all.map((p) => p[0]));
  let vMax = yMax ?? Math.max(...all.map((p) => p[1]), 1) * 1.15;
  if (yMax) vMax = yMax;

  const x = (t) => PL + ((t - t0) / Math.max(1, t1 - t0)) * (W - PL - PR);
  const y = (v) => PT + (1 - Math.min(v, vMax) / vMax) * (H - PT - PB);

  const gridVals = [0.25, 0.5, 0.75, 1].map((f) => f * vMax);
  const grid = gridVals
    .map((v) => `<line class="gridline" x1="${PL}" y1="${y(v)}" x2="${W - PR}" y2="${y(v)}"/>
      <text x="2" y="${y(v) + 3}">${vMax >= 1e6 ? fmtBytes(v) : Math.round(v) + unit}</text>`)
    .join("");

  const hours = (t1 - t0) / 3600;
  let timeLabels = "";
  if (hours > 49) {
    // day-scale ranges: label at day boundaries, at most ~8 labels
    const stepDays = Math.max(1, Math.ceil(hours / 24 / 7));
    for (let t = Math.ceil(t0 / 86400) * 86400; t <= t1; t += 86400 * stepDays) {
      const d = new Date(t * 1000);
      timeLabels += `<text x="${x(t)}" y="${H - 4}" text-anchor="middle">${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}</text>`;
    }
  } else {
    const labelEvery = hours > 24 ? 6 : hours > 8 ? 3 : 1;
    for (let t = Math.ceil(t0 / 3600) * 3600; t <= t1; t += 3600) {
      const d = new Date(t * 1000);
      if (d.getHours() % labelEvery !== 0) continue;
      timeLabels += `<text x="${x(t)}" y="${H - 4}" text-anchor="middle">${String(d.getHours()).padStart(2, "0")}:00</text>`;
    }
  }

  const paths = series
    .map((s) => {
      const pts = s.points.map((p) => `${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(" ");
      const area = `${PL},${y(0)} ${pts} ${x(s.points[s.points.length - 1][0]).toFixed(1)},${y(0)}`;
      return `${s.fill ? `<polygon class="area" points="${area}" fill="${s.color}"/>` : ""}
        <polyline class="line" points="${pts}" stroke="${s.color}"/>`;
    })
    .join("");

  return `<div class="chart"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    ${grid}
    <line class="axis" x1="${PL}" y1="${y(0)}" x2="${W - PR}" y2="${y(0)}"/>
    ${timeLabels}${paths}
  </svg></div>`;
}

// ---------- views ----------

async function renderFleet() {
  const { agents } = await api("/agents");
  if (agents.length === 0) {
    app.innerHTML = `<div class="panel" style="text-align:center;padding:3rem">
      <h2>No sheep in the flock yet</h2>
      <p class="muted">Enroll your first VPS to start monitoring.</p>
      <button class="btn primary" onclick="openEnroll()">+ Add VPS</button>
    </div>`;
    return;
  }
  app.innerHTML = `<div class="fleet">${agents
    .map((a) => {
      const state = onlineState(a);
      const memPct = a.mem_total ? (100 * a.mem_used) / a.mem_total : null;
      return `<a class="card" href="#/agents/${esc(a.id)}">
        <div class="row1">
          <span class="dot ${state}" title="${state === "on" ? "online" : "offline"}"></span>
          <h3>${esc(a.name)}</h3>
          <span class="muted" style="font-size:.78rem">${ago(a.last_seen)}</span>
        </div>
        <div class="chips">
          <span class="chip">${esc(a.os || "unknown os")}</span>
          ${a.capabilities.docker ? `<span class="chip">🐳 ${esc(a.containers_running)}/${esc(a.containers_total)} up</span>` : ""}
          ${updatesChip(a)}
          ${a.image_updates_available > 0 ? `<span class="chip chip-warn" title="container image updates">⬆ ${esc(a.image_updates_available)}</span>` : ""}
          ${cveChip(a)}
          ${a.reboot_required ? '<span class="chip chip-crit">↻ reboot</span>' : ""}
          <span class="chip">v${esc(a.agent_version || "?")}</span>
        </div>
        ${meter("CPU", a.cpu_pct)}
        ${meter("MEM", memPct)}
        ${meter("DISK", a.worst_disk_pct)}
      </a>`;
    })
    .join("")}</div>`;
}

let chartRange = "48h"; // 48h | 168h | 720h

window.setChartRange = function setChartRange(r) {
  chartRange = r;
  route();
};

async function renderAgent(id) {
  const [agent, metrics, jobsResp] = await Promise.all([
    api(`/agents/${id}`),
    api(`/agents/${id}/metrics?range=${chartRange}`),
    api(`/agents/${id}/jobs?limit=15`),
  ]);
  const docker = agent.capabilities.docker
    ? await Promise.all([api(`/agents/${id}/containers`), api(`/agents/${id}/container-events`)])
    : null;
  const updates = ["apt", "dnf"].includes(agent.capabilities.pkg) ? await api(`/agents/${id}/updates`) : null;
  const cves = updates ? await api(`/agents/${id}/cves`) : null;
  const pts = metrics.points;
  const snap = agent.snapshot;
  const state = onlineState(agent);

  const series = (col) => pts.map((p) => [p.ts, p[col]]);
  const memPctSeries = pts.map((p) => [p.ts, p.mem_total ? (100 * p.mem_used) / p.mem_total : 0]);

  const disks = (snap?.disks ?? [])
    .map((d) => meter(esc(d.mount), d.used_pct, `${d.used_pct.toFixed(0)}% of ${fmtBytes(d.total)}`))
    .join("");

  const topProcs = (list) =>
    (list ?? []).map((p) => `<tr><td class="mono">${esc(p.pid)}</td><td>${esc(p.name)}</td><td>${p.pct.toFixed(1)}%</td></tr>`).join("");

  app.innerHTML = `
    <p><a href="#/">← fleet</a></p>
    <div class="detail-head">
      <span class="dot ${state}"></span>
      <h2>${esc(agent.name)}</h2>
      <span class="muted">${esc(agent.hostname)} · ${esc(agent.os)} · ${esc(agent.kernel)} · agent v${esc(agent.agent_version)}
        · up ${fmtUptime(snap?.uptime_s)} · seen ${ago(agent.last_seen)}</span>
      <span style="flex:1"></span>
      <span class="range-tabs">${["48h", "168h", "720h"]
        .map((r, i) => `<button class="btn ${chartRange === r ? "primary" : ""}" onclick="setChartRange('${r}')">${["48h", "7d", "30d"][i]}</button>`)
        .join("")}</span>
      <button class="btn danger" data-host="${esc(agent.hostname)}"
        onclick="rebootAgent('${esc(agent.id)}', this.dataset.host)">↻ Reboot</button>
      <button class="btn danger" data-name="${esc(agent.name)}"
        onclick="removeAgent('${esc(agent.id)}', this.dataset.name)" title="revoke the token and delete all data">✕ Remove</button>
    </div>
    <div class="charts">
      <div class="panel"><h4>CPU % <span style="color:var(--warn)">■ steal</span></h4>
        ${chart([
          { points: series("cpu_pct"), color: "var(--accent)", fill: true },
          { points: series("cpu_steal"), color: "var(--warn)" },
        ], { yMax: 100 })}</div>
      <div class="panel"><h4>Memory %</h4>
        ${chart([{ points: memPctSeries, color: "var(--ok)", fill: true }], { yMax: 100 })}</div>
      <div class="panel"><h4>Worst disk %</h4>
        ${chart([{ points: series("worst_disk_pct"), color: "var(--warn)", fill: true }], { yMax: 100 })}</div>
      <div class="panel"><h4>Load (1m)</h4>
        ${chart([{ points: series("load1"), color: "var(--accent)", fill: true }], { unit: "" })}</div>
    </div>
    <div class="charts">
      <div class="panel"><h4>Disks</h4>${disks || '<p class="muted">no data yet</p>'}</div>
      <div class="panel"><h4>Top processes</h4>
        <table><tr><th>pid</th><th>by CPU</th><th>%</th></tr>${topProcs(snap?.top_procs?.cpu)}</table>
        <table><tr><th>pid</th><th>by MEM</th><th>%</th></tr>${topProcs(snap?.top_procs?.mem)}</table>
      </div>
    </div>
    ${cves ? cvePanel(id, cves) : ""}
    ${updates ? updatesPanel(id, updates, agent) : ""}
    ${docker ? dockerPanels(id, docker[0], docker[1]) : ""}
    <div class="panel" style="margin-top:1rem"><h4>Recent jobs</h4>
      <table>
        <tr><th>type</th><th>status</th><th>origin</th><th>queued</th></tr>
        ${jobsResp.jobs
          .map(
            (j) => `<tr class="job-row" onclick="showJob('${esc(j.id)}')" style="cursor:pointer" title="show raw result">
              <td class="mono">${esc(j.type)}</td>
              <td class="status-${esc(j.status)}">${esc(j.status)}</td>
              <td class="mono">${esc(j.origin)}</td>
              <td class="muted">${ago(new Date(j.queued_at * 1000).toISOString())}</td></tr>`,
          )
          .join("")}
      </table>
    </div>`;
}

// ---------- updates ----------

function updatesChip(a) {
  if (a.updates_total == null) return "";
  if (a.updates_total === 0) return '<span class="chip">✓ up to date</span>';
  const cls = a.updates_security > 0 ? "chip-crit" : "chip-warn";
  const sec = a.updates_security > 0 ? ` (${esc(a.updates_security)} sec)` : "";
  return `<span class="chip ${cls}">📦 ${esc(a.updates_total)}${sec}</span>`;
}

function updatesPanel(agentId, u, agent) {
  if (!u || u.checked_at === null) return "";
  const autoToggle = `<label class="muted" style="font-size:.8rem;display:inline-flex;gap:.35rem;align-items:center;margin-left:auto">
    <input type="checkbox" ${agent?.auto_security_updates ? "checked" : ""}
      onchange="toggleAutoPatch('${esc(agentId)}', this)">
    auto-apply security updates <span title="Applies security-only updates automatically after each daily check (max once/24h). Requires --enable-updates sudoers on the VPS.">ⓘ</span>
  </label>`;
  const pkgRows = (u.packages ?? [])
    .slice(0, 40)
    .map(
      (p) => `<tr><td>${p.security ? "🔒" : ""} ${esc(p.name)}</td>
        <td class="mono muted">${esc(p.current || "—")}</td><td class="mono">${esc(p.candidate)}</td></tr>`,
    )
    .join("");
  const more = (u.packages?.length ?? 0) > 40 ? `<p class="muted">…and ${u.packages.length - 40} more</p>` : "";
  return `<div class="panel" style="margin-top:1rem">
    <h4>📦 Updates — ${esc(u.total_count)} pending${u.security_count ? `, <span class="status-error">${esc(u.security_count)} security</span>` : ""}
      ${u.reboot_required ? ' · <span class="status-error">reboot required</span>' : ""}
      <span class="muted">(${esc(u.package_manager)}, checked ${ago(u.checked_at)})</span></h4>
    ${u.total_count > 0 ? `
      <div class="copy-row">
        <button class="btn" onclick="applyUpdates('${esc(agentId)}', 'security')" ${u.security_count === 0 ? "disabled" : ""}>Apply security only</button>
        <button class="btn primary" onclick="applyUpdates('${esc(agentId)}', 'all')">Apply all updates</button>
        ${autoToggle}
      </div>
      <table><tr><th>package</th><th>current</th><th>candidate</th></tr>${pkgRows}</table>${more}` : ""}
  </div>`;
}

// ---------- CVEs ----------

function cveChip(a) {
  if (a.cve_kev > 0) return `<span class="chip chip-crit" title="pending updates fix CVEs that are being exploited right now">🔥 ${Number(a.cve_kev)} exploited</span>`;
  if (a.cve_critical > 0) return `<span class="chip chip-crit" title="pending updates fix critical CVEs">🛡 ${Number(a.cve_critical)} critical</span>`;
  return "";
}

function cvePanel(agentId, c) {
  const scan = `<button class="btn mini" onclick="scanCves('${esc(agentId)}')">Scan now</button>`;
  if (c.checked_at === null) {
    return `<div class="panel" style="margin-top:1rem"><h4>🛡 CVEs <span class="muted">(not scanned yet — needs agent 1.0 or newer)</span> ${scan}</h4></div>`;
  }
  const rows = c.notable
    .slice(0, 25)
    .map(
      (n) => `<tr>
        <td><a href="https://www.cve.org/CVERecord?id=${encodeURIComponent(n.cve)}" target="_blank" rel="noopener noreferrer">${esc(n.cve)}</a></td>
        <td>${n.kev ? '<span class="chip chip-crit" title="CISA Known Exploited Vulnerabilities">🔥 exploited</span>' : ""}
          ${n.score !== null ? `CVSS ${Number(n.score).toFixed(1)}` : n.priority ? `${esc(n.priority)} (Ubuntu)` : ""}</td>
        <td>${esc(n.package)}</td>
        <td class="mono muted">${esc(n.current || "—")}</td><td class="mono">${esc(n.fixed_version)}</td></tr>`,
    )
    .join("");
  const more = c.notable.length > 25 ? `<p class="muted">…and ${c.notable.length - 25} more</p>` : "";
  const counts = [
    c.kev_count > 0 ? `<span class="status-error">${Number(c.kev_count)} actively exploited</span>` : "",
    c.critical_count > 0 ? `<span class="status-error">${Number(c.critical_count)} critical</span>` : "",
  ].filter(Boolean);
  return `<div class="panel" style="margin-top:1rem">
    <h4>🛡 CVEs fixed by pending updates — ${counts.join(", ") || (c.unscored_count > 0 ? "none critical so far" : "none known to be critical or exploited")}
      <span class="muted">(${Number(c.total_count)} in total, checked ${ago(c.checked_at)}${c.unscored_count > 0 ? `, still looking up severity for ${Number(c.unscored_count)}` : ""}${c.unrated_count > 0 ? `, ${Number(c.unrated_count)} not rated by anyone yet` : ""})</span> ${scan}</h4>
    ${rows ? `<table><tr><th>CVE</th><th>severity</th><th>package</th><th>installed</th><th>fixed in</th></tr>${rows}</table>${more}` : ""}
  </div>`;
}

window.scanCves = async function scanCves(agentId) {
  try {
    await api(`/agents/${agentId}/jobs`, { method: "POST", body: JSON.stringify({ type: "cve.check" }) });
    alert("Queued — results appear here within a few minutes.");
  } catch (err) {
    alert(`Failed: ${err.message}`);
  }
};

window.applyUpdates = async function applyUpdates(agentId, mode) {
  const what = mode === "security" ? "SECURITY updates" : "ALL pending updates";
  if (!confirm(`Apply ${what} on this VPS now?\n\nThe package manager runs non-interactively; existing config files are kept.`)) return;
  try {
    await api(`/agents/${agentId}/jobs`, { method: "POST", body: JSON.stringify({ type: "updates.apply", params: { mode } }) });
    alert("Queued — runs on the agent's next check-in. Watch the job log for output.");
  } catch (err) {
    alert(`Failed: ${err.message}`);
  }
};

// ---------- docker ----------

const STATE_COLOR = { running: "ok", restarting: "warn", paused: "warn", exited: "crit", dead: "crit", created: "muted", removed: "muted" };

function dockerPanels(agentId, containersResp, eventsResp) {
  const { host, containers } = containersResp;
  const groups = new Map();
  for (const c of containers) {
    const key = c.compose_project || "(no compose project)";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }

  const dfTotal = host?.system_df
    ? host.system_df.images_b + host.system_df.containers_b + host.system_df.volumes_b + host.system_df.build_cache_b
    : null;

  const rows = [...groups.entries()]
    .map(
      ([project, list]) => `
      <tr><td colspan="5" class="muted" style="padding-top:.6rem">📦 ${esc(project)}</td></tr>
      ${list
        .map((c) => {
          const stateCls = STATE_COLOR[c.state] ?? "muted";
          const health = c.health !== "none" ? ` · ${esc(c.health)}` : "";
          const mem = c.state === "running" ? `${fmtBytes(c.mem_used)}${c.mem_limit ? " / " + fmtBytes(c.mem_limit) : ""}` : "—";
          return `<tr>
            <td><span class="dot ${c.state === "running" ? "on" : "off"}" style="display:inline-block"></span> ${esc(c.name)}
              ${c.restart_count > 0 ? `<span class="chip" title="restart count">↻ ${esc(c.restart_count)}</span>` : ""}
              ${c.image_update_available ? '<span class="chip chip-warn" title="newer image in registry">⬆</span>' : ""}</td>
            <td class="mono muted">${esc(c.image)}</td>
            <td class="status-${stateCls === "ok" ? "done" : stateCls === "crit" ? "error" : "queued"}">${esc(c.state)}${health}</td>
            <td class="mono">${c.state === "running" ? c.cpu_pct.toFixed(1) + "% · " + mem : "—"}</td>
            <td class="row-actions"><button class="btn mini" data-name="${esc(c.name)}"
                onclick="showLogs('${esc(agentId)}', this.dataset.name)">logs</button>
              <button class="btn mini" data-name="${esc(c.name)}"
                onclick="restartContainer('${esc(agentId)}', this.dataset.name)">restart</button>
              ${c.image_update_available ? `<button class="btn mini primary" data-name="${esc(c.name)}" data-image="${esc(c.image)}"
                onclick="updateContainer('${esc(agentId)}', this.dataset.name, this.dataset.image)">update</button>` : ""}</td>
          </tr>`;
        })
        .join("")}`,
    )
    .join("");

  const events = (eventsResp.events ?? [])
    .slice(0, 12)
    .map(
      (e) => `<tr><td class="muted">${ago(new Date(e.ts * 1000).toISOString())}</td>
        <td>${esc(e.container_name)}</td>
        <td class="mono">${esc(e.from_state)} → <span class="status-${e.to_state === "running" ? "done" : "error"}">${esc(e.to_state)}</span></td></tr>`,
    )
    .join("");

  return `
    <div class="panel" style="margin-top:1rem">
      <h4>🐳 Containers${host ? ` — Docker ${esc(host.docker_version)}${dfTotal !== null ? `, ${fmtBytes(dfTotal)} disk` : ""}` : ""}</h4>
      <table><tr><th>name</th><th>image</th><th>state</th><th>cpu · mem</th><th></th></tr>${rows}</table>
    </div>
    ${events ? `<div class="panel" style="margin-top:1rem"><h4>Container events (7d)</h4><table>${events}</table></div>` : ""}`;
}

window.restartContainer = async function restartContainer(agentId, name) {
  if (!confirm(`Restart container "${name}"?`)) return;
  try {
    await api(`/agents/${agentId}/jobs`, { method: "POST", body: JSON.stringify({ type: "docker.restart", params: { name } }) });
    alert(`Restart queued — runs on the agent's next check-in (≤30s).`);
  } catch (err) {
    alert(`Failed: ${err.message}`);
  }
};

// ---------- ad-hoc job helpers (Milestone 6) ----------

async function enqueueAndWait(agentId, type, params, tries = 25) {
  const { id } = await api(`/agents/${agentId}/jobs`, { method: "POST", body: JSON.stringify({ type, params }) });
  for (let i = 0; i < tries; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const job = await api(`/jobs/${id}`);
    if (["done", "error", "timeout", "unsupported"].includes(job.status)) return job;
  }
  throw new Error("timed out waiting for the agent (is it online?)");
}

window.showLogs = async function showLogs(agentId, name) {
  const dialog = document.getElementById("enroll-dialog");
  const body = document.getElementById("enroll-body");
  body.innerHTML = `<h3 class="mono" style="margin:0">📜 ${esc(name)}</h3><p class="muted">Fetching logs from the agent…</p>`;
  dialog.showModal();
  try {
    const job = await enqueueAndWait(agentId, "docker.logs", { name, tail: 200 });
    if (job.status !== "done") throw new Error(job.result_error ?? job.status);
    body.innerHTML = `
      <h3 class="mono" style="margin:0">📜 ${esc(name)} <span class="muted" style="font-size:.75rem">last 200 lines${job.raw?.payload?.truncated ? " (truncated)" : ""}</span></h3>
      <pre class="token-box" style="max-height:60vh;overflow:auto;white-space:pre">${esc(job.raw?.payload?.lines ?? "(empty)")}</pre>
      <p class="muted" style="font-size:.75rem">Log results are kept 24 h.</p>`;
  } catch (err) {
    body.innerHTML += `<p class="status-error">Failed: ${esc(err.message)}</p>`;
  }
};

window.updateContainer = async function updateContainer(agentId, name, image) {
  if (!confirm(`Update container "${name}"?\n\nPulls the newest "${image}" and recreates the container with identical config. Rolls back automatically if the new one doesn't start.\n\nNote: compose-managed containers may be reverted by your next 'compose up'.`)) return;
  try {
    await api(`/agents/${agentId}/jobs`, { method: "POST", body: JSON.stringify({ type: "docker.update", params: { name } }) });
    alert("Queued — the recreate runs on the agent's next check-in; watch the job log.");
  } catch (err) {
    alert(`Failed: ${err.message}`);
  }
};

window.rebootAgent = async function rebootAgent(agentId, hostname) {
  const typed = prompt(`⚠️ Reboot this VPS?\n\nThe machine reboots ~1 minute after the agent picks up the job.\nType the hostname (${hostname}) to confirm:`);
  if (typed === null) return;
  if (typed.trim() !== hostname) {
    alert("Hostname didn't match — reboot cancelled.");
    return;
  }
  try {
    await api(`/agents/${agentId}/jobs`, { method: "POST", body: JSON.stringify({ type: "system.reboot" }) });
    alert("Reboot queued. The VPS will briefly go offline; it should be back within a few minutes.");
  } catch (err) {
    alert(`Failed: ${err.message}`);
  }
};

window.removeAgent = async function removeAgent(agentId, name) {
  if (!confirm(`Remove "${name}" from Shepherd?\n\nRevokes its token and deletes all its data (metrics, jobs, alerts). A still-running agent on that VPS would need uninstalling separately (install.sh --uninstall). Re-enrolling later creates a fresh entry.`)) return;
  try {
    await api(`/agents/${agentId}`, { method: "DELETE" });
    location.hash = "#/";
  } catch (err) {
    alert(`Failed: ${err.message}`);
  }
};

window.toggleAutoPatch = async function toggleAutoPatch(agentId, checkbox) {
  try {
    await api(`/agents/${agentId}`, { method: "PATCH", body: JSON.stringify({ auto_security_updates: checkbox.checked }) });
  } catch (err) {
    checkbox.checked = !checkbox.checked;
    alert(`Failed: ${err.message}`);
  }
};

// ---------- job debug view ----------

window.showJob = async function showJob(id) {
  const dialog = document.getElementById("enroll-dialog");
  const body = document.getElementById("enroll-body");
  body.innerHTML = `<p class="muted">Loading…</p>`;
  dialog.showModal();
  try {
    const j = await api(`/jobs/${id}`);
    body.innerHTML = `
      <h3 style="margin:0" class="mono">${esc(j.type)} <span class="status-${esc(j.status)}">${esc(j.status)}</span></h3>
      <p class="muted mono" style="font-size:.75rem">${esc(j.id)} · ${esc(j.origin)}
        · queued ${ago(new Date(j.queued_at * 1000).toISOString())}${j.result_error ? ` · <span class="status-error">${esc(j.result_error)}</span>` : ""}</p>
      <pre class="token-box" style="max-height:50vh;overflow:auto">${esc(JSON.stringify(j.raw?.payload ?? j.params, null, 2))}</pre>
      <p class="muted" style="font-size:.75rem">Raw results are kept 14 days.</p>`;
  } catch (err) {
    body.innerHTML = `<p class="status-error">Failed: ${esc(err.message)}</p>`;
  }
};

// ---------- alerts ----------

async function refreshAlertBadge() {
  try {
    const { alerts } = await api("/alerts?state=open");
    const badge = document.getElementById("alert-badge");
    badge.textContent = alerts.length;
    badge.hidden = alerts.length === 0;
  } catch {
    /* badge is cosmetic */
  }
}

function alertRow(a, withAck) {
  const sev = a.state === "resolved" ? "resolved" : a.severity;
  const when = new Date(a.fired_at * 1000).toISOString().replace("T", " ").slice(0, 16);
  return `<div class="alert-row">
    <span class="sev sev-${sev}">${a.state === "resolved" ? "resolved" : a.severity}</span>
    <a href="#/agents/${esc(a.agent_id)}">${esc(a.agent_name)}</a>
    <span style="flex:1">${esc(a.message)}</span>
    ${a.state === "acknowledged" ? '<span class="muted">acked</span>' : ""}
    <span class="muted mono">${when}</span>
    ${withAck && a.state === "firing" ? `<button class="btn" onclick="ackAlert('${esc(a.id)}')">Ack</button>` : ""}
  </div>`;
}

window.ackAlert = async function ackAlert(id) {
  try {
    await api(`/alerts/${id}/ack`, { method: "POST" });
    route();
  } catch (err) {
    alert(`Failed: ${err.message}`);
  }
};

async function renderAlerts() {
  const [{ alerts }, { settings }] = await Promise.all([api("/alerts?state=all"), api("/settings")]);
  const open = alerts.filter((a) => a.state !== "resolved");
  const resolved = alerts.filter((a) => a.state === "resolved").slice(0, 20);
  const ntfy = settings["notify.ntfy"] ?? {};
  const webhook = settings["notify.webhook"] ?? {};
  const email = settings["notify.email"] ?? {};
  const t = settings["alert.thresholds"] ?? {};

  app.innerHTML = `
    <div class="panel"><h4>🔔 Open alerts (${open.length})</h4>
      ${open.map((a) => alertRow(a, true)).join("") || '<p class="muted">All quiet in the pasture.</p>'}
    </div>
    <div class="panel" style="margin-top:1rem"><h4>Recently resolved</h4>
      ${resolved.map((a) => alertRow(a, false)).join("") || '<p class="muted">none yet</p>'}
    </div>
    <div class="charts" style="margin-top:1rem">
      <div class="panel"><h4>📣 ntfy channel</h4>
        <div class="form-grid">
          <label>enabled</label><input type="checkbox" id="ntfy-on" ${ntfy.enabled ? "checked" : ""}>
          <label>topic URL</label><input type="text" id="ntfy-url" placeholder="https://ntfy.sh/your-secret-topic" value="${esc(ntfy.url ?? "")}">
          <label>min severity</label><select id="ntfy-sev">
            <option value="warning" ${ntfy.min_severity !== "critical" ? "selected" : ""}>warning+</option>
            <option value="critical" ${ntfy.min_severity === "critical" ? "selected" : ""}>critical only</option>
          </select>
        </div>
      </div>
      <div class="panel"><h4>🪝 Webhook channel</h4>
        <div class="form-grid">
          <label>enabled</label><input type="checkbox" id="wh-on" ${webhook.enabled ? "checked" : ""}>
          <label>URL</label><input type="text" id="wh-url" placeholder="https://…" value="${esc(webhook.url ?? "")}">
          <label>min severity</label><select id="wh-sev">
            <option value="warning" ${webhook.min_severity !== "critical" ? "selected" : ""}>warning+</option>
            <option value="critical" ${webhook.min_severity === "critical" ? "selected" : ""}>critical only</option>
          </select>
        </div>
        <p class="muted" style="font-size:.78rem">HMAC signing: set the <span class="mono">SHEPHERD_WEBHOOK_SECRET</span> Worker secret.</p>
      </div>
      <div class="panel"><h4>✉️ Email channel</h4>
        <div class="form-grid">
          <label>enabled</label><input type="checkbox" id="em-on" ${email.enabled ? "checked" : ""}>
          <label>from</label><input type="text" id="em-from" placeholder="shepherd@yourdomain" value="${esc(email.from ?? "")}">
          <label>to</label><input type="text" id="em-to" placeholder="you@example.com" value="${esc(email.to ?? "")}">
          <label>API URL</label><input type="text" id="em-url" placeholder="https://api.resend.com/emails (default)" value="${esc(email.url ?? "")}">
          <label>min severity</label><select id="em-sev">
            <option value="warning" ${email.min_severity !== "critical" ? "selected" : ""}>warning+</option>
            <option value="critical" ${email.min_severity === "critical" ? "selected" : ""}>critical only</option>
          </select>
        </div>
        <p class="muted" style="font-size:.78rem">Resend-compatible API; key via the <span class="mono">SHEPHERD_EMAIL_API_KEY</span> Worker secret.</p>
      </div>
      <div class="panel"><h4>🎚 Thresholds</h4>
        <div class="form-grid">
          <label>disk warn %</label><input type="number" id="t-dwarn" value="${esc(t.disk_warn_pct ?? 85)}">
          <label>disk critical %</label><input type="number" id="t-dcrit" value="${esc(t.disk_crit_pct ?? 95)}">
          <label>offline after (min)</label><input type="number" id="t-off" value="${esc(t.offline_min ?? 5)}">
          <label>CPU sustained %</label><input type="number" id="t-cpu" value="${esc(t.cpu_sustained_pct ?? 90)}">
          <label>security stale (days)</label><input type="number" id="t-sec" value="${esc(t.security_stale_days ?? 3)}">
        </div>
      </div>
    </div>
    <div class="copy-row" style="margin-top:1rem">
      <button class="btn primary" onclick="saveAlertSettings()">Save settings</button>
      <span id="save-status" class="muted"></span>
    </div>`;
}

window.saveAlertSettings = async function saveAlertSettings() {
  const v = (id) => document.getElementById(id);
  const body = {
    "notify.ntfy": { enabled: v("ntfy-on").checked, url: v("ntfy-url").value.trim(), min_severity: v("ntfy-sev").value },
    "notify.webhook": { enabled: v("wh-on").checked, url: v("wh-url").value.trim(), min_severity: v("wh-sev").value },
    "notify.email": {
      enabled: v("em-on").checked,
      from: v("em-from").value.trim(),
      to: v("em-to").value.trim(),
      url: v("em-url").value.trim(),
      min_severity: v("em-sev").value,
    },
    "alert.thresholds": {
      disk_warn_pct: Number(v("t-dwarn").value),
      disk_crit_pct: Number(v("t-dcrit").value),
      offline_min: Number(v("t-off").value),
      cpu_sustained_pct: Number(v("t-cpu").value),
      security_stale_days: Number(v("t-sec").value),
    },
  };
  try {
    await api("/settings", { method: "PUT", body: JSON.stringify(body) });
    document.getElementById("save-status").textContent = "saved ✓";
  } catch (err) {
    document.getElementById("save-status").textContent = `failed: ${err.message}`;
  }
};

// ---------- enroll dialog ----------

window.openEnroll = async function openEnroll() {
  const dialog = document.getElementById("enroll-dialog");
  const body = document.getElementById("enroll-body");
  body.innerHTML = `<h2>Enroll a new VPS</h2><p class="muted">Creating enrollment token…</p>`;
  dialog.showModal();
  try {
    const t = await api("/enroll-tokens", { method: "POST", body: "{}" });
    body.innerHTML = `
      <h2>Enroll a new VPS</h2>
      <p>Run this on the VPS as root — it downloads the agent, enrolls, and starts the
         systemd service. Single-use token, valid until <b>${new Date(t.expires_at).toLocaleTimeString()}</b>.</p>
      <pre class="token-box" id="enroll-cmd"></pre>
      <div class="form-grid" style="margin:.6rem 0">
        <label><input type="checkbox" id="flag-updates" checked onchange="renderEnrollCmd()"> allow OS updates</label>
        <span class="muted" style="font-size:.78rem">sudoers rule for the package manager — needed for "Apply updates" and auto security patching</span>
        <label><input type="checkbox" id="flag-reboot" onchange="renderEnrollCmd()"> allow reboots</label>
        <span class="muted" style="font-size:.78rem">sudoers rule for <span class="mono">shutdown</span> — needed for the ↻ Reboot button</span>
      </div>
      <div class="copy-row">
        <button class="btn primary" id="enroll-copy">Copy command</button>
        <span class="muted">Rerun later with different flags to change grants · uninstall via <span class="mono">install.sh --uninstall</span></span>
      </div>`;
    window.renderEnrollCmd = () => {
      const flags =
        (document.getElementById("flag-updates").checked ? " --enable-updates" : "") +
        (document.getElementById("flag-reboot").checked ? " --enable-reboot" : "");
      const cmd = `curl -fsSL ${location.origin}/install.sh | sudo bash -s -- --server ${location.origin} --token ${t.token}${flags}`;
      document.getElementById("enroll-cmd").textContent = cmd;
      const btn = document.getElementById("enroll-copy");
      btn.textContent = "Copy command";
      btn.onclick = () => navigator.clipboard.writeText(cmd).then(() => (btn.textContent = "Copied!"));
    };
    window.renderEnrollCmd();
  } catch (err) {
    body.innerHTML = `<p class="status-error">Failed: ${esc(err.message)}</p>`;
  }
};

document.getElementById("add-vps").addEventListener("click", () => window.openEnroll());

// ---------- router ----------

async function route() {
  clearTimeout(refreshTimer);
  const hash = location.hash || "#/";
  refreshAlertBadge();
  try {
    const agentMatch = /^#\/agents\/(a_[0-9A-Z]+)$/.exec(hash);
    if (agentMatch) {
      await renderAgent(agentMatch[1]);
      refreshTimer = setTimeout(route, 60_000);
    } else if (hash === "#/alerts") {
      await renderAlerts(); // no auto-refresh here — it would wipe in-progress settings edits
    } else {
      await renderFleet();
      refreshTimer = setTimeout(route, 30_000);
    }
  } catch (err) {
    app.innerHTML = `<div class="panel"><p class="status-error">Error: ${esc(err.message)}</p></div>`;
    refreshTimer = setTimeout(route, 30_000);
  }
}

window.addEventListener("hashchange", route);
route();
