import { corsHeaders, errorMessage, json, preflight, readJson } from "../_shared/http.ts";
import { getConfiguredModelIds, getDefaultModelId, resolveModel, sendChatCompletion } from "../_shared/models.ts";

async function hashKey(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function bearer(req: Request) {
  const authorization = req.headers.get("Authorization") || "";
  return authorization.match(/^Bearer\s+(aur_live_[A-Za-z0-9_-]{35,})$/)?.[1] || "";
}

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  if (!["POST", "GET"].includes(req.method)) return json({ error: "Use POST for chat completions or GET ?action=models for the model catalogue." }, 405);
  try {
    const rawKey = bearer(req);
    if (!rawKey) return json({ error: "A valid Aurora API key is required in the Authorization: Bearer header." }, 401);
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const url = Deno.env.get("SUPABASE_URL") || "";
    if (!serviceKey || !url) return json({ error: "Aurora API server configuration is incomplete." }, 503);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const digest = await hashKey(rawKey);
    const { data: key, error: keyError } = await db.from("developer_api_keys").select("id,user_id,organization_id,requests_per_minute").eq("key_hash", digest).is("revoked_at", null).maybeSingle();
    if (keyError || !key) return json({ error: "API key is invalid or revoked." }, 401);
    let entitlementQuery = db.from("billing_subscriptions").select("plan,current_period_end").in("status", ["active", "trialing"]).order("updated_at", { ascending: false }).limit(5);
    if (key.organization_id) {
      const { data: membership, error: membershipError } = await db.from("organization_memberships").select("id").eq("organization_id", key.organization_id).eq("user_id", key.user_id).in("role", ["owner", "admin", "member"]).maybeSingle();
      if (membershipError) throw new Error(`Organisation membership check failed: ${membershipError.message}`);
      if (!membership) return json({ error: "This API key is disabled because its creator is no longer an active member of its organisation." }, 403);
      entitlementQuery = entitlementQuery.eq("organization_id", key.organization_id);
    } else {
      entitlementQuery = entitlementQuery.eq("user_id", key.user_id).is("organization_id", null);
    }
    const { data: entitlements, error: entitlementError } = await entitlementQuery;
    if (entitlementError) throw new Error(`Subscription entitlement check failed: ${entitlementError.message}`);
    const now = Date.now();
    const quotaByPlan: Record<string, number> = { free: 30, pro: 120, team: 300, enterprise: 600 };
    const effectiveQuota = (entitlements || []).reduce((best: number, item: any) => {
      if (item.current_period_end && new Date(item.current_period_end).getTime() < now) return best;
      return Math.max(best, quotaByPlan[String(item.plan || "free")] || 30);
    }, 30);
    // Stored quota is a ceiling at key creation; current subscription can reduce it
    // immediately after expiry/downgrade. Recreate the key to raise a new plan quota.
    const requestLimit = Math.min(Number(key.requests_per_minute) || 30, effectiveQuota);
    const { data: permitted, error: limitError } = await db.rpc("aurora_consume_developer_api_limit", { p_key_id: key.id, p_limit: requestLimit });
    if (limitError) throw new Error(`API quota check failed: ${limitError.message}`);
    if (permitted !== true) return json({ error: "API rate limit reached. Wait until the next minute or use a higher plan." }, 429);

    if (req.method === "GET") {
      if (new URL(req.url).searchParams.get("action") !== "models") return json({ error: "Use GET ?action=models to retrieve configured model IDs." }, 400);
      const models = getConfiguredModelIds().filter((id) => resolveModel(id)).map((id) => ({ id, provider: resolveModel(id)?.provider }));
      await db.from("developer_api_usage").insert({ key_id: key.id, user_id: key.user_id, model: "__models__", status: "success", latency_ms: 0 });
      await db.from("developer_api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", key.id);
      return json({ object: "list", data: models, default_model: getDefaultModelId(), api_version: "aurora-v1" });
    }

    const body = await readJson(req);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length || messages.length > 60) return json({ error: "Provide between 1 and 60 messages." }, 400);
    for (const item of messages) {
      if (!item || !["system", "user", "assistant"].includes(item.role) || typeof item.content !== "string") {
        return json({ error: "This API release accepts text messages with system, user or assistant roles. Use the dedicated image/video endpoints for media generation; provider-specific multimodal chat input will be enabled by a compatible adapter." }, 400);
      }
    }
    const requestedModel = typeof body.model === "string" ? body.model.trim() : "";
    const model = !requestedModel || requestedModel === "__auto__" ? getDefaultModelId() : requestedModel;
    if (!model || !getConfiguredModelIds().includes(model) || !resolveModel(model)) return json({ error: "Requested model is not available to this API key. Use GET ?action=models to list configured models." }, 403);
    const stream = body.stream === true;
    const started = Date.now();
    let status: "success" | "failed" = "failed";
    try {
      const upstream = await sendChatCompletion(model, {
        messages,
        stream,
        temperature: Math.max(0, Math.min(Number(body.temperature) || 0.65, 2)),
        max_tokens: Math.max(1, Math.min(Number(body.max_tokens) || 2048, 8192)),
      }, 120_000);
      if (!upstream.ok) {
        const detail = (await upstream.text()).slice(0, 700);
        return json({ error: `Model provider returned HTTP ${upstream.status}.`, details: detail }, 502);
      }
      status = "success";
      if (stream) {
        if (!upstream.body) return json({ error: "Model provider did not return a streaming response." }, 502);
        const headers = { ...corsHeaders, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no", "X-Aurora-Model": model, "X-Aurora-Provider": resolveModel(model)?.provider || "unknown" };
        await db.from("developer_api_usage").insert({ key_id: key.id, user_id: key.user_id, model, status, latency_ms: Date.now() - started });
        await db.from("developer_api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", key.id);
        return new Response(upstream.body, { status: 200, headers });
      }
      const result = await upstream.json();
      result.model = model;
      result.aurora = { provider: resolveModel(model)?.provider, api: "aurora-v1" };
      return new Response(JSON.stringify(result), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    } finally {
      // For streaming, usage is recorded when the upstream stream is accepted; the client may disconnect later.
      if (!stream || status !== "success") {
        await db.from("developer_api_usage").insert({ key_id: key.id, user_id: key.user_id, model, status, latency_ms: Date.now() - started });
        await db.from("developer_api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", key.id);
      }
    }
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
