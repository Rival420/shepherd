// Agent authentication — docs-shepherd/01-Architecture/Security.md
// Bearer token + X-Shepherd-Agent-Id; token compared as SHA-256 in constant time.
import { sha256Hex, timingSafeEqualHex } from "../lib/crypto";
import { getAgentById, type AgentRow } from "../store/store";

export async function authenticateAgent(request: Request, db: D1Database): Promise<AgentRow | null> {
  const auth = request.headers.get("Authorization") ?? "";
  const agentIdHeader = request.headers.get("X-Shepherd-Agent-Id") ?? "";
  if (!auth.startsWith("Bearer ") || agentIdHeader === "") return null;

  const token = auth.slice("Bearer ".length).trim();
  const agent = await getAgentById(db, agentIdHeader);
  if (!agent || agent.status !== "active") return null;

  const tokenHash = await sha256Hex(token);
  if (!timingSafeEqualHex(tokenHash, agent.token_hash)) return null;
  return agent;
}
