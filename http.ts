export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-aurora-cron-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function preflight(req: Request): Response | null {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  return null;
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  const maxBytes = 12 * 1024 * 1024;
  const declaredLength = Number(req.headers.get("content-length") || 0);
  if (declaredLength > maxBytes) throw new Error("Request body is too large. Keep uploads and messages within the 12 MB request limit.");
  const raw = await req.text();
  if (new TextEncoder().encode(raw).byteLength > maxBytes) throw new Error("Request body is too large. Keep uploads and messages within the 12 MB request limit.");
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
    return value as Record<string, unknown>;
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

export async function requireUser(req: Request): Promise<{ id: string; email?: string | null; email_confirmed_at?: string | null; is_anonymous?: boolean }> {
  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  const authorization = req.headers.get("Authorization");
  if (!url || !anon || !authorization) throw new Error("Supabase anonymous session is missing. Reconnect the workspace.");
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
  const client = createClient(url, anon, { global: { headers: { Authorization: authorization } }, auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) throw new Error("Valid Supabase session required.");
  return { id: data.user.id, email: data.user.email, email_confirmed_at: (data.user as any).email_confirmed_at || null, is_anonymous: Boolean((data.user as any).is_anonymous) };
}

export async function enforceRateLimit(req: Request, userId: string, bucket: string, limit: number): Promise<void> {
  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  const authorization = req.headers.get("Authorization");
  if (!url || !anon || !authorization) throw new Error("Supabase session is required for rate limiting.");
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
  const client = createClient(url, anon, { global: { headers: { Authorization: authorization } }, auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.rpc("aurora_consume_rate_limit", { p_bucket: bucket, p_limit: limit });
  if (error) throw new Error(`Rate-limit check failed: ${error.message}`);
  if (data !== true) throw new Error("Rate limit reached for this anonymous session. Please wait before retrying.");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected server error.";
}

export function cleanString(value: unknown, max = 12000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
