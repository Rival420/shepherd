// Notification dispatch — ntfy, HMAC-signed generic webhook, and email via a
// Resend-compatible HTTP API. (No Telegram — owner's explicit preference.)
// Channel config lives in the settings table; secrets in Worker secrets.
// docs-shepherd/02-Features/Alerting.md · 04-Operations/Configuration.md
import type { Notification } from "./engine";

interface ChannelConfig {
  enabled?: boolean;
  url?: string;
  min_severity?: "warning" | "critical";
  from?: string; // email only
  to?: string; // email only
}

const EMOJI = { fired: "🔴", resolved: "🟢", reminder: "🔁", info: "ℹ️" } as const;

export function formatMessage(n: Notification): string {
  const label = n.kind === "resolved" ? "resolved" : n.kind === "info" ? "info" : n.severity;
  return `${EMOJI[n.kind]} [${label}] ${n.agentName}: ${n.message}`;
}

function wants(cfg: ChannelConfig, n: Notification): boolean {
  if (!cfg.enabled || !cfg.url) return false;
  if (cfg.min_severity === "critical" && n.severity !== "critical" && n.kind !== "resolved") return false;
  return true;
}

async function channelConfig(db: D1Database, key: string): Promise<ChannelConfig> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  if (!row) return {};
  try {
    return JSON.parse(row.value) as ChannelConfig;
  } catch {
    return {};
  }
}

/** Fire-and-forget dispatch — callers wrap in ctx.waitUntil(). */
export async function dispatch(env: Env, notifications: Notification[]): Promise<void> {
  if (notifications.length === 0) return;
  const [ntfy, webhook, email] = await Promise.all([
    channelConfig(env.DB, "notify.ntfy"),
    channelConfig(env.DB, "notify.webhook"),
    channelConfig(env.DB, "notify.email"),
  ]);

  const sends: Promise<unknown>[] = [];
  for (const n of notifications) {
    const link = `${env.BASE_URL}/#/agents/${n.agentId}`;
    if (wants(email, n) && email.from && email.to && env.SHEPHERD_EMAIL_API_KEY) {
      sends.push(sendEmail(env, email, n, link));
    }
    if (wants(ntfy, n)) {
      sends.push(
        fetch(ntfy.url as string, {
          method: "POST",
          headers: {
            Title: "Shepherd",
            Priority: n.severity === "critical" && n.kind !== "resolved" ? "high" : "default",
            Click: link,
          },
          body: formatMessage(n),
        }).catch((err) => console.error(JSON.stringify({ event: "notify_ntfy_failed", error: String(err) }))),
      );
    }
    if (wants(webhook, n)) {
      sends.push(sendWebhook(env, webhook.url as string, n, link));
    }
  }
  await Promise.all(sends);
}

// Resend-compatible: POST {from, to, subject, text} with a Bearer key. Any
// provider with this shape works; the URL is configurable (default Resend).
async function sendEmail(env: Env, cfg: ChannelConfig, n: Notification, link: string): Promise<void> {
  const url = cfg.url && cfg.url !== "" ? cfg.url : "https://api.resend.com/emails";
  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.SHEPHERD_EMAIL_API_KEY}` },
    body: JSON.stringify({
      from: cfg.from,
      to: [cfg.to],
      subject: formatMessage(n).slice(0, 120),
      text: `${formatMessage(n)}\n\n${link}`,
    }),
  })
    .then((res) => {
      if (!res.ok) console.error(JSON.stringify({ event: "notify_email_failed", status: res.status }));
    })
    .catch((err) => console.error(JSON.stringify({ event: "notify_email_failed", error: String(err) })));
}

async function sendWebhook(env: Env, url: string, n: Notification, link: string): Promise<void> {
  const body = JSON.stringify({
    kind: n.kind,
    severity: n.severity,
    agent_id: n.agentId,
    agent_name: n.agentName,
    message: n.message,
    text: formatMessage(n),
    link,
  });
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (env.SHEPHERD_WEBHOOK_SECRET) {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(env.SHEPHERD_WEBHOOK_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
    headers["X-Shepherd-Signature"] = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  await fetch(url, { method: "POST", headers, body }).catch((err) =>
    console.error(JSON.stringify({ event: "notify_webhook_failed", error: String(err) })),
  );
}
