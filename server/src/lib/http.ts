// Response helpers — error shape per docs-shepherd/03-Data-Model/API-Reference.md
import type { ApiError } from "../generated/schema";

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function apiError(status: number, code: string, message: string): Response {
  const body: ApiError = { error: { code, message } };
  return json(body, status);
}

export const nowEpoch = () => Math.floor(Date.now() / 1000);

/** Parse a JSON body, returning null on malformed input. */
export async function parseJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}
