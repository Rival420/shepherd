// POST /api/v1/enroll — docs-shepherd/01-Architecture/Communication-Protocol.md
import type { EnrollRequest, EnrollResponse } from "../generated/schema";
import { newToken, sha256Hex } from "../lib/crypto";
import { apiError, json, nowEpoch, parseJson } from "../lib/http";
import { agentId } from "../lib/ids";
import { getEnrollToken } from "../store/store";

export async function handleEnroll(request: Request, env: Env): Promise<Response> {
  const body = await parseJson<EnrollRequest>(request);
  if (!body || typeof body.enroll_token !== "string" || typeof body.hostname !== "string" || body.hostname === "") {
    return apiError(400, "bad_request", "expected { enroll_token, hostname }");
  }

  const now = nowEpoch();
  const enrollHash = await sha256Hex(body.enroll_token);
  const tokenRow = await getEnrollToken(env.DB, enrollHash);
  if (!tokenRow || tokenRow.uses_left < 1 || tokenRow.expires_at < now) {
    return apiError(401, "invalid_enroll_token", "enrollment token is invalid, expired, or used up");
  }

  const id = agentId();
  const token = newToken("shp");
  const tokenHash = await sha256Hex(token);

  await env.DB.batch([
    env.DB
      .prepare(
        "INSERT INTO agents (id, name, hostname, token_hash, capabilities, status, created_at) VALUES (?, ?, ?, ?, '{}', 'active', ?)",
      )
      .bind(id, body.hostname, body.hostname, tokenHash, now),
    env.DB
      .prepare("UPDATE enroll_tokens SET uses_left = uses_left - 1 WHERE token_hash = ? AND uses_left > 0")
      .bind(enrollHash),
  ]);

  const resp: EnrollResponse = { agent_id: id, agent_token: token };
  return json(resp, 201);
}
