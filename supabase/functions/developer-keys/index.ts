import { enforceRateLimit, errorMessage, json, preflight, readJson, requireUser, cleanString } from "../_shared/http.ts";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "developer-keys", 12);
    const body = await readJson(req);
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    const url = Deno.env.get("SUPABASE_URL") || "";
    if (!serviceKey || !url) return json({ error: "Server-side Supabase service configuration is incomplete." }, 503);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const action = cleanString(body.action, 20);

    if (action === "list") {
      const { data, error } = await db.from("developer_api_keys").select("id,name,key_prefix,requests_per_minute,organization_id,created_at,last_used_at,revoked_at").eq("user_id", user.id).order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      const keys = data || [];
      const ids = keys.map((item: any) => item.id);
      let usage: any[] = [];
      if (ids.length) {
        const { data: rows, error: usageError } = await db.from("developer_api_usage").select("key_id,status,created_at").in("key_id", ids).gte("created_at", new Date(Date.now() - 30 * 86400000).toISOString()).limit(5000);
        if (usageError) throw new Error(usageError.message);
        usage = rows || [];
      }
      return json({ keys: keys.map((key: any) => ({ ...key, requests_30d: usage.filter((x: any) => x.key_id === key.id).length, successes_30d: usage.filter((x: any) => x.key_id === key.id && x.status === "success").length })), usage_window_days: 30 });
    }

    if (action === "create") {
      const name = cleanString(body.name, 80);
      if (!name) return json({ error: "Give this API key a name." }, 400);
      let plan = "free";
      const organizationId = cleanString(body.organization_id, 64);
      if (organizationId) {
        if (!/^[0-9a-f-]{36}$/i.test(organizationId)) return json({ error: "A valid organisation ID is required." }, 400);
        const { data: membership, error: membershipError } = await db.from("organization_memberships").select("role").eq("organization_id", organizationId).eq("user_id", user.id).maybeSingle();
        if (membershipError) throw new Error(membershipError.message);
        if (!membership || !["owner", "admin", "member"].includes(membership.role)) return json({ error: "You must be an active organisation member to create an organisation-scoped key." }, 403);
        const { data: orgPlans, error: orgPlanError } = await db.from("billing_subscriptions").select("plan,current_period_end").eq("organization_id", organizationId).in("status", ["active", "trialing"]).order("updated_at", { ascending: false }).limit(5);
        if (orgPlanError) throw new Error(orgPlanError.message);
        const now = Date.now();
        const planRank: Record<string, number> = { free: 0, pro: 1, team: 2, enterprise: 3 };
        for (const item of orgPlans || []) {
          if (item.current_period_end && new Date(item.current_period_end).getTime() < now) continue;
          const candidate = String(item.plan || "free");
          if ((planRank[candidate] ?? 0) > (planRank[plan] ?? 0)) plan = candidate;
        }
      } else {
        const { data: personalPlans, error: personalPlanError } = await db.from("billing_subscriptions").select("plan,current_period_end").eq("user_id", user.id).is("organization_id", null).in("status", ["active", "trialing"]).order("updated_at", { ascending: false }).limit(5);
        if (personalPlanError) throw new Error(personalPlanError.message);
        const now = Date.now();
        const planRank: Record<string, number> = { free: 0, pro: 1, team: 2, enterprise: 3 };
        for (const item of personalPlans || []) {
          if (item.current_period_end && new Date(item.current_period_end).getTime() < now) continue;
          const candidate = String(item.plan || "free");
          if ((planRank[candidate] ?? 0) > (planRank[plan] ?? 0)) plan = candidate;
        }
      }
      const quotaByPlan: Record<string, number> = { free: 30, pro: 120, team: 300, enterprise: 600 };
      const keyLimitByPlan: Record<string, number> = { free: 10, pro: 25, team: 100, enterprise: 250 };
      const { count, error: countError } = await db.from("developer_api_keys").select("id", { count: "exact", head: true }).eq("user_id", user.id).is("revoked_at", null);
      if (countError) throw new Error(countError.message);
      if ((count || 0) >= keyLimitByPlan[plan]) return json({ error: `Your ${plan} plan allows up to ${keyLimitByPlan[plan]} active API keys. Revoke an unused key or upgrade your plan.` }, 429);
      const raw = new Uint8Array(32); crypto.getRandomValues(raw);
      const secret = `aur_live_${toBase64Url(raw)}`;
      const keyPrefix = secret.slice(0, 20);
      const keyHash = await sha256(secret);
      const { data, error } = await db.from("developer_api_keys").insert({ user_id: user.id, name, key_prefix: keyPrefix, key_hash: keyHash, requests_per_minute: quotaByPlan[plan], organization_id: organizationId || null }).select("id,name,key_prefix,requests_per_minute,organization_id,created_at").single();
      if (error) throw new Error(error.message);
      // The raw secret is returned only in this response. It is never stored or retrievable again.
      return json({ key: secret, record: data, plan, organization_id: organizationId || null, warning: `Copy this key now. It will not be shown again. Current plan: ${plan}; quota: ${quotaByPlan[plan]} requests per minute.` }, 201);
    }

    if (action === "revoke") {
      const id = cleanString(body.id, 64);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return json({ error: "A valid API key ID is required." }, 400);
      const { data, error } = await db.from("developer_api_keys").update({ revoked_at: new Date().toISOString() }).eq("id", id).eq("user_id", user.id).is("revoked_at", null).select("id").maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) return json({ error: "Active API key not found for this workspace." }, 404);
      return json({ revoked: true, id });
    }
    return json({ error: "Action must be list, create or revoke." }, 400);
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
