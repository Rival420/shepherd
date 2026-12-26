// Shepherd server — Cloudflare Worker entrypoint.
// Architecture: docs-shepherd/01-Architecture/Server.md
// API surface:  docs-shepherd/03-Data-Model/API-Reference.md
import {
  handleAgentDetail,
  handleAgentMetrics,
  handleContainerEvents,
  handleContainers,
  handleCreateEnrollToken,
  handleEnqueueJob,
  handleAckAlert,
  handleAgentCves,
  handleDeleteAgent,
  handleGetSettings,
  handleJobDetail,
  handleListAgents,
  handleListAlerts,
  handleListJobs,
  handlePatchAgent,
  handlePutSettings,
  handleUpdates,
} from "./api/admin";
import { handleCheckin } from "./api/checkin";
import { handleEnroll } from "./api/enroll";
import { requireDashboardAuth } from "./auth/dashboard";
import { runCveTick } from "./cve/cve";
import { apiError } from "./lib/http";
import { runMinuteTick, runNightly } from "./scheduler/scheduler";

const AGENT_JOBS_RE = /^\/api\/v1\/agents\/([^/]+)\/jobs$/;
const AGENT_METRICS_RE = /^\/api\/v1\/agents\/([^/]+)\/metrics$/;
const AGENT_CONTAINERS_RE = /^\/api\/v1\/agents\/([^/]+)\/containers$/;
const AGENT_CONTAINER_EVENTS_RE = /^\/api\/v1\/agents\/([^/]+)\/container-events$/;
const AGENT_UPDATES_RE = /^\/api\/v1\/agents\/([^/]+)\/updates$/;
const AGENT_CVES_RE = /^\/api\/v1\/agents\/([^/]+)\/cves$/;
const ALERT_ACK_RE = /^\/api\/v1\/alerts\/([^/]+)\/ack$/;
const JOB_DETAIL_RE = /^\/api\/v1\/jobs\/([^/]+)$/;
const AGENT_DETAIL_RE = /^\/api\/v1\/agents\/([^/]+)$/;

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    try {
      // Agent realm — public, token-authenticated (docs-shepherd/01-Architecture/Security.md)
      if (pathname === "/api/v1/checkin" && method === "POST") return await handleCheckin(request, env, ctx);
      if (pathname === "/api/v1/enroll" && method === "POST") return await handleEnroll(request, env);

      // Dashboard realm — behind Cloudflare Access
      if (pathname.startsWith("/api/")) {
        const denied = await requireDashboardAuth(request, env);
        if (denied) return denied;

        if (pathname === "/api/v1/enroll-tokens" && method === "POST") return await handleCreateEnrollToken(request, env);
        if (pathname === "/api/v1/agents" && method === "GET") return await handleListAgents(request, env);
        if (pathname === "/api/v1/alerts" && method === "GET") return await handleListAlerts(request, env);
        if (pathname === "/api/v1/settings" && method === "GET") return await handleGetSettings(request, env);
        if (pathname === "/api/v1/settings" && method === "PUT") return await handlePutSettings(request, env);

        const ackMatch = ALERT_ACK_RE.exec(pathname);
        if (ackMatch && method === "POST") return await handleAckAlert(request, env, ackMatch[1]);

        const jobMatch = JOB_DETAIL_RE.exec(pathname);
        if (jobMatch && method === "GET") return await handleJobDetail(request, env, jobMatch[1]);

        const jobsMatch = AGENT_JOBS_RE.exec(pathname);
        if (jobsMatch) {
          if (method === "POST") return await handleEnqueueJob(request, env, jobsMatch[1]);
          if (method === "GET") return await handleListJobs(request, env, jobsMatch[1]);
        }

        const metricsMatch = AGENT_METRICS_RE.exec(pathname);
        if (metricsMatch && method === "GET") return await handleAgentMetrics(request, env, metricsMatch[1]);

        const containersMatch = AGENT_CONTAINERS_RE.exec(pathname);
        if (containersMatch && method === "GET") return await handleContainers(request, env, containersMatch[1]);

        const eventsMatch = AGENT_CONTAINER_EVENTS_RE.exec(pathname);
        if (eventsMatch && method === "GET") return await handleContainerEvents(request, env, eventsMatch[1]);

        const updatesMatch = AGENT_UPDATES_RE.exec(pathname);
        if (updatesMatch && method === "GET") return await handleUpdates(request, env, updatesMatch[1]);

        const cvesMatch = AGENT_CVES_RE.exec(pathname);
        if (cvesMatch && method === "GET") return await handleAgentCves(request, env, cvesMatch[1]);

        const detailMatch = AGENT_DETAIL_RE.exec(pathname);
        if (detailMatch && method === "GET") return await handleAgentDetail(request, env, detailMatch[1]);
        if (detailMatch && method === "PATCH") return await handlePatchAgent(request, env, detailMatch[1]);
        if (detailMatch && method === "DELETE") return await handleDeleteAgent(request, env, detailMatch[1]);

        return apiError(404, "not_found", `no route: ${method} ${pathname}`);
      }

      // Everything else: static dashboard assets
      return await env.ASSETS.fetch(request);
    } catch (err) {
      console.error(JSON.stringify({ event: "unhandled_error", path: pathname, error: String(err) }));
      return apiError(500, "internal", "internal error");
    }
  },

  // Cron Triggers (UTC) — docs-shepherd/01-Architecture/Server.md
  async scheduled(controller, env, _ctx): Promise<void> {
    switch (controller.cron) {
      case "* * * * *":
        await minuteTick(env);
        break;
      case "0 3 * * *":
        await nightly(env);
        break;
      default:
        console.warn(JSON.stringify({ event: "unknown_cron", cron: controller.cron }));
    }
  },
} satisfies ExportedHandler<Env>;

// Minute: schedule expansion (+ M4 adds offline alerts). Nightly: retention
// (+ M5 adds downsampling and backup export).
async function minuteTick(env: Env): Promise<void> {
  await runMinuteTick(env);
  try {
    await runCveTick(env); // depends on third-party feeds; must never break monitoring
  } catch (err) {
    console.error(JSON.stringify({ event: "cve_tick_failed", error: String(err) }));
  }
}

async function nightly(env: Env): Promise<void> {
  await runNightly(env);
}
