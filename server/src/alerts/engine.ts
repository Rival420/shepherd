// Alert reconciliation engine — docs-shepherd/02-Features/Alerting.md.
//
// Callers evaluate a set of rules for an agent (ingest-time) or the fleet
// (minute cron) into desired Conditions; reconcile() diffs them against open
// alerts for THOSE rules and produces D1 statements + notifications:
//   - active + no open alert            → create 'firing', notify
//   - active + open alert clearing      → cancel clearing (re-fired in window)
//   - clear  + open alert               → start 5-min clearing window
//   - clear  + window elapsed           → resolve, notify
import type { Condition } from "./rules";
import { alertId } from "../lib/ids";

export const RESOLVE_DAMPING_S = 300;

export interface OpenAlertRow {
  id: string;
  rule: string;
  agent_id: string;
  subject: string;
  severity: "warning" | "critical";
  state: "firing" | "acknowledged";
  message: string;
  fired_at: number;
  clearing_since: number | null;
  last_notified_at: number | null;
}

export interface Notification {
  kind: "fired" | "resolved" | "reminder" | "info";
  severity: "warning" | "critical";
  agentId: string;
  agentName: string;
  message: string;
}

export function loadOpenAlerts(db: D1Database, agentId?: string) {
  const base = "SELECT * FROM alerts WHERE state != 'resolved'";
  const stmt = agentId ? db.prepare(`${base} AND agent_id = ?`).bind(agentId) : db.prepare(base);
  return stmt.all<OpenAlertRow>();
}

export function reconcile(
  db: D1Database,
  agentId: string,
  agentName: string,
  evaluatedRules: string[],
  conditions: Condition[],
  openAlerts: OpenAlertRow[],
  now: number,
): { stmts: D1PreparedStatement[]; notifications: Notification[] } {
  const stmts: D1PreparedStatement[] = [];
  const notifications: Notification[] = [];
  const open = openAlerts.filter((a) => a.agent_id === agentId && evaluatedRules.includes(a.rule));
  const activeKey = new Set(conditions.map((c) => `${c.rule}|${c.subject}`));

  for (const c of conditions) {
    const existing = open.find((a) => a.rule === c.rule && a.subject === c.subject);
    if (!existing) {
      stmts.push(
        db
          .prepare(
            "INSERT INTO alerts (id, rule, agent_id, subject, severity, state, message, fired_at, last_notified_at) VALUES (?, ?, ?, ?, ?, 'firing', ?, ?, ?)",
          )
          .bind(alertId(), c.rule, agentId, c.subject, c.severity, c.message, now, now),
      );
      notifications.push({ kind: "fired", severity: c.severity, agentId, agentName, message: c.message });
    } else {
      // refresh message/severity; cancel a pending resolve (flap damping)
      stmts.push(
        db
          .prepare("UPDATE alerts SET message = ?, severity = ?, clearing_since = NULL WHERE id = ?")
          .bind(c.message, c.severity, existing.id),
      );
    }
  }

  for (const a of open) {
    if (activeKey.has(`${a.rule}|${a.subject}`)) continue;
    if (a.clearing_since === null) {
      stmts.push(db.prepare("UPDATE alerts SET clearing_since = ? WHERE id = ?").bind(now, a.id));
    } else if (now - a.clearing_since >= RESOLVE_DAMPING_S) {
      stmts.push(db.prepare("UPDATE alerts SET state = 'resolved', resolved_at = ? WHERE id = ?").bind(now, a.id));
      notifications.push({
        kind: "resolved",
        severity: a.severity,
        agentId,
        agentName,
        message: a.message,
      });
    }
  }

  return { stmts, notifications };
}

/** Unacknowledged critical alerts re-notify every remind_critical_h hours. */
export function dueReminders(openAlerts: OpenAlertRow[], remindAfterS: number, now: number): OpenAlertRow[] {
  return openAlerts.filter(
    (a) =>
      a.state === "firing" &&
      a.severity === "critical" &&
      (a.last_notified_at === null || now - a.last_notified_at >= remindAfterS),
  );
}
