// Dashboard-realm auth — docs-shepherd/01-Architecture/Security.md.
//
// Production: Cloudflare Access in front + independent JWT validation here,
// so the protection can't be bypassed by a misconfigured Access route.
// Unconfigured (no ACCESS_AUD yet) → fail closed.
// Dev: DEV_DISABLE_ACCESS=true in server/.dev.vars (never in wrangler.jsonc).
import { apiError } from "../lib/http";
import { verifyAccessJwt } from "./access";

export async function requireDashboardAuth(request: Request, env: Env): Promise<Response | null> {
  if (env.DEV_DISABLE_ACCESS === "true") return null;

  if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) {
    return apiError(
      403,
      "access_not_configured",
      "ACCESS_AUD/ACCESS_TEAM_DOMAIN are unset — create the Access application and set them (docs: 04-Operations/Deployment.md)",
    );
  }

  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return apiError(403, "access_jwt_missing", "no Cf-Access-Jwt-Assertion header — is Cloudflare Access in front?");

  const claims = await verifyAccessJwt(token, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
  if (!claims) return apiError(403, "access_jwt_invalid", "Access JWT failed validation");
  return null;
}
