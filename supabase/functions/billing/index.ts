import { cleanString, enforceRateLimit, errorMessage, json, preflight, readJson, requireUser } from "../_shared/http.ts";

class BillingError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

async function getAdminClient() {
  const url = Deno.env.get("SUPABASE_URL") || "";
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !key) throw new BillingError("Server-side Supabase service configuration is incomplete.", 503);
  const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function stripePost(path: string, values: Record<string, string>, idempotencyKey: string) {
  const secret = Deno.env.get("STRIPE_SECRET_KEY") || "";
  if (!secret) throw new Error("Stripe billing is not configured. Set STRIPE_SECRET_KEY; signed manual invoicing remains an alternative.");
  const form = new URLSearchParams(values);
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": idempotencyKey },
    body: form,
    signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Stripe request failed (HTTP ${response.status}).`);
  return data;
}

async function requireOrgAdmin(db: any, organizationId: string, userId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(organizationId)) throw new BillingError("A valid organisation ID is required.", 400);
  const { data, error } = await db.from("organization_memberships").select("role").eq("organization_id", organizationId).eq("user_id", userId).maybeSingle();
  if (error) throw new BillingError(error.message, 500);
  if (!data || !["owner", "admin"].includes(data.role)) throw new BillingError("Only organisation owners and administrators can manage team billing.", 403);
}

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    if (req.method !== "POST") return json({ error: "Use POST for checkout or billing-portal actions." }, 405);
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "billing", 10);
    if (user.is_anonymous || !user.email || !user.email_confirmed_at) return json({ error: "Sign in to a permanent AURORA account with a verified email address before managing a paid subscription." }, 403);
    const body = await readJson(req);
    const action = cleanString(body.action, 20);
    const organizationId = cleanString(body.organization_id, 64);
    const baseUrl = (Deno.env.get("AURORA_APP_BASE_URL") || "").replace(/\/$/, "");
    if (!/^https:\/\//i.test(baseUrl)) return json({ error: "Set AURORA_APP_BASE_URL to your public HTTPS application URL." }, 503);
    const priceMap: Record<string, string> = {
      pro: Deno.env.get("STRIPE_PRICE_PRO_MONTHLY") || "",
      team: Deno.env.get("STRIPE_PRICE_TEAM_MONTHLY") || "",
      enterprise: Deno.env.get("STRIPE_PRICE_ENTERPRISE_MONTHLY") || "",
    };

    if (action === "checkout") {
      const plan = cleanString(body.plan, 16).toLowerCase();
      if (!(plan in priceMap)) return json({ error: "Plan must be pro, team or enterprise." }, 400);
      if (["team", "enterprise"].includes(plan) && !organizationId) return json({ error: "Select an organisation for a Team or Enterprise subscription." }, 400);
      const db = await getAdminClient();
      if (organizationId) await requireOrgAdmin(db, organizationId, user.id);
      const price = priceMap[plan];
      if (!price) return json({ error: `The ${plan} plan has no configured Stripe price. Set STRIPE_PRICE_${plan.toUpperCase()}_MONTHLY or use a signed manual invoice / sales contract.` }, 503);
      const values: Record<string, string> = {
        mode: "subscription",
        "line_items[0][price]": price,
        "line_items[0][quantity]": "1",
        customer_email: user.email,
        client_reference_id: user.id,
        "metadata[user_id]": user.id,
        "metadata[plan]": plan,
        "subscription_data[metadata][user_id]": user.id,
        "subscription_data[metadata][plan]": plan,
        success_url: `${baseUrl}/?billing=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/?billing=cancelled`,
      };
      if (organizationId) {
        values["metadata[organization_id]"] = organizationId;
        values["subscription_data[metadata][organization_id]"] = organizationId;
      }
      const session = await stripePost("checkout/sessions", values, `aurora-checkout-${user.id}-${crypto.randomUUID()}`);
      if (!session.url) throw new Error("Stripe did not return a Checkout URL.");
      return json({ checkout_url: session.url, session_id: session.id, plan, organization_id: organizationId || null });
    }

    if (action === "portal") {
      const db = await getAdminClient();
      let row: any = null;
      if (organizationId) {
        await requireOrgAdmin(db, organizationId, user.id);
        const { data: orgRow, error: orgError } = await db.from("billing_subscriptions").select("stripe_customer_id").eq("organization_id", organizationId).not("stripe_customer_id", "is", null).order("updated_at", { ascending: false }).limit(1).maybeSingle();
        if (orgError) throw new BillingError(orgError.message, 500);
        row = orgRow;
      }
      // An organisation may exist before it has a Stripe customer. Fall back to
      // this verified user's personal subscription instead of trapping the user.
      if (!row?.stripe_customer_id) {
        const { data: personalRow, error: personalError } = await db.from("billing_subscriptions").select("stripe_customer_id").eq("user_id", user.id).is("organization_id", null).not("stripe_customer_id", "is", null).order("updated_at", { ascending: false }).limit(1).maybeSingle();
        if (personalError) throw new BillingError(personalError.message, 500);
        row = personalRow;
      }
      if (!row?.stripe_customer_id) return json({ error: "No Stripe customer is linked to this account or organisation yet. Contact the billing owner or use the manual invoice route." }, 404);
      const session = await stripePost("billing_portal/sessions", { customer: row.stripe_customer_id, return_url: `${baseUrl}/?page=organization` }, `aurora-portal-${user.id}-${crypto.randomUUID()}`);
      return json({ portal_url: session.url });
    }
    return json({ error: "Action must be checkout or portal." }, 400);
  } catch (error) { return json({ error: errorMessage(error) }, error instanceof BillingError ? error.status : 500); }
});
