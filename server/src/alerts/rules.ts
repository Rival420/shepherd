// Alert rule definitions + threshold resolution —
// docs-shepherd/02-Features/Alerting.md ("Built-in rules").
export interface Thresholds {
  disk_warn_pct: number;
  disk_crit_pct: number;
  inodes_pct: number;
  cpu_sustained_pct: number;
  cpu_sustained_min: number;
  mem_available_pct: number;
  mem_sustained_min: number;
  offline_min: number;
  restart_loop_count: number;
  restart_loop_window_min: number;
  security_stale_days: number;
  reboot_pending_days: number;
  remind_critical_h: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  disk_warn_pct: 85,
  disk_crit_pct: 95,
  inodes_pct: 90,
  cpu_sustained_pct: 90,
  cpu_sustained_min: 10,
  mem_available_pct: 10,
  mem_sustained_min: 10,
  offline_min: 5,
  restart_loop_count: 3,
  restart_loop_window_min: 10,
  security_stale_days: 3,
  reboot_pending_days: 7,
  remind_critical_h: 6,
};

/** settings['alert.thresholds'] JSON over defaults, then agent-scope overrides. */
export function resolveThresholds(
  settingsJson: string | null,
  overrides: Array<{ rule: string; params: string }>,
): Thresholds {
  let t: Thresholds = { ...DEFAULT_THRESHOLDS };
  if (settingsJson) {
    try {
      t = { ...t, ...(JSON.parse(settingsJson) as Partial<Thresholds>) };
    } catch {
      // keep defaults on malformed settings
    }
  }
  for (const o of overrides) {
    try {
      t = { ...t, ...(JSON.parse(o.params) as Partial<Thresholds>) };
    } catch {
      // skip malformed override
    }
  }
  return t;
}

/** A rule condition observed during one evaluation pass. */
export interface Condition {
  rule: string;
  subject: string;
  severity: "warning" | "critical";
  message: string;
}
