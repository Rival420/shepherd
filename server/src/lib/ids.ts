// Prefixed ULIDs (docs-shepherd/03-Data-Model/Database-Schema.md — Conventions)

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rand = new Uint8Array(16);
  crypto.getRandomValues(rand);
  let random = "";
  for (let i = 0; i < 16; i++) {
    random += CROCKFORD[rand[i] % 32];
  }
  return time + random;
}

export const agentId = () => `a_${ulid()}`;
export const jobId = () => `j_${ulid()}`;
export const alertId = () => `al_${ulid()}`;
