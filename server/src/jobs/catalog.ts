// Job catalog defaults — docs-shepherd/02-Features/Job-System.md
// Only types present in schema/jobs/ (→ JOB_TYPES) are accepted; timeouts for
// future types are listed here already so the table matches the vault's catalog.
import { JOB_TYPES, type JobType } from "../generated/schema";

export const DEFAULT_TIMEOUT_S: Record<string, number> = {
  "metrics.collect": 15,
  "docker.inspect": 30,
  "updates.check": 300,
  "updates.apply": 1800,
  "cve.check": 240, // below the 5 min offline threshold: jobs block check-ins
  "docker.restart": 60,
  "docker.logs": 30,
  "docker.checkupdates": 120,
  "docker.update": 600,
  "system.reboot": 10,
  "agent.ping": 5,
  "agent.info": 10,
};

export function isKnownJobType(type: string): type is JobType {
  return (JOB_TYPES as readonly string[]).includes(type);
}

export function timeoutFor(type: string, params: Record<string, unknown>): number {
  const override = params["timeout_s"];
  if (typeof override === "number" && override > 0) return Math.floor(override);
  return DEFAULT_TIMEOUT_S[type] ?? 30;
}
