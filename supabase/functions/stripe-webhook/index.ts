import { corsHeaders, errorMessage, json, preflight } from "../_shared/http.ts";

function constantTimeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function toHex(bytes: Uint8Array) { return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""); }
async function verifyStripeSignature(raw: string, header: string, secret: string) {
  const parts = header.split(",").map((p) => p.trim());
  const timestamp = parts.find((p) => p.startsWith("t="))?.slice(2) || "";
  const signatures = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!/^\d+$/.test(timestamp) || !signatures.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${raw}`)));
  const expected = toHex(digest);
  return signatures.some((sig) => constantTimeEqual(sig, expected));
}

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  if (req.method !== "POST") return json({ error: "POST required." }, 405);
  try {
    const secret = Deno.env.get("STRIPE_WEBHOOK_SECRET") || "";
    const signature = req.headers.get("Stripe-Signature") || "";
    if (!secret || !signature) return json({ error: "Stripe webhook signing secret or signature is missing." }, 401);
    const raw = await req.text();
    if (raw.length > 1024 * 1024) return json({ error: "Webhook body is too large." }, 413);
    if (!await verifyStripeSignature(raw, signature, secret)) return json({ error: "Stripe webhook signature is invalid or too old." }, 401);
    const event = JSON.parse(raw);
    if (!event?.id || !event?.type || !event?.data?.object) return json({ error: "Malformed Stripe event." }, 400);
    const url = Deno.env.get("SUPABASE_URL") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!url || !serviceKey) return json({ error: "Server database configuration is incomplete." }, 503);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: prior } = await db.from("billing_events").select("processing_status").eq("stripe_event_id", event.id).maybeSingle();
    if (prior?.processing_status === "processed") return json({ received: true, duplicate: true });
    const { error: eventStartError } = await db.from("billing_events").upsert({ stripe_event_id: event.id, event_type: event.type, processing_status: "processing", error: null }, { onConflict: "stripe_event_id" });
    if (eventStartError) throw new Error(`Webhook ledger write failed: ${eventStartError.message}`);
    try {
      const object = event.data.object;
      const userId = String(object?.metadata?.user_id || object?.client_reference_id || "");
      if (event.type === "checkout.session.completed") {
        // Checkout completion is not itself an entitlement grant. The signed
        // customer.subscription.* lifecycle event below determines actual status.
        if (object.mode !== "subscription") {
          // This release only mirrors subscription products; one-off payments are ignored.
        }
      } else if (event.type === "customer.subscription.created" || event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
        const id = String(object.id || "");
        const metadataUser = String(object.metadata?.user_id || userId);
        if (id && metadataUser) {
          const item = object.items?.data?.[0];
          const priceId = String(item?.price?.id || "");
          const inferredPlanByPrice: Record<string, string> = {};
          const proPrice = Deno.env.get("STRIPE_PRICE_PRO_MONTHLY") || "";
          const teamPrice = Deno.env.get("STRIPE_PRICE_TEAM_MONTHLY") || "";
          const enterprisePrice = Deno.env.get("STRIPE_PRICE_ENTERPRISE_MONTHLY") || "";
          if (proPrice) inferredPlanByPrice[proPrice] = "pro";
          if (teamPrice) inferredPlanByPrice[teamPrice] = "team";
          if (enterprisePrice) inferredPlanByPrice[enterprisePrice] = "enterprise";
          const plan = String(object.metadata?.plan || inferredPlanByPrice[priceId] || "pro");
          const organizationId = String(object.metadata?.organization_id || "") || null;
          const { error: subscriptionError } = await db.from("billing_subscriptions").upsert({ user_id: metadataUser, organization_id: organizationId, stripe_customer_id: String(object.customer || ""), stripe_subscription_id: id, stripe_price_id: priceId || null, plan: ["pro", "team", "enterprise"].includes(plan) ? plan : "pro", status: event.type === "customer.subscription.deleted" ? "canceled" : String(object.status || "inactive"), current_period_end: object.current_period_end ? new Date(Number(object.current_period_end) * 1000).toISOString() : null, cancel_at_period_end: Boolean(object.cancel_at_period_end), updated_at: new Date().toISOString() }, { onConflict: "stripe_subscription_id" });
          if (subscriptionError) throw new Error(`Subscription update failed: ${subscriptionError.message}`);
        }
      } else if (event.type === "invoice.payment_failed") {
        const customer = String(object.customer || "");
        if (customer) {
          const { error } = await db.from("billing_subscriptions").update({ status: "past_due", updated_at: new Date().toISOString() }).eq("stripe_customer_id", customer);
          if (error) throw new Error(`Could not mark subscription past_due: ${error.message}`);
        }
      } else if (event.type === "invoice.payment_succeeded") {
        const customer = String(object.customer || "");
        if (customer) {
          const { error } = await db.from("billing_subscriptions").update({ status: "active", updated_at: new Date().toISOString() }).eq("stripe_customer_id", customer).eq("status", "past_due");
          if (error) throw new Error(`Could not reactivate paid subscription: ${error.message}`);
        }
      }
      const { error: eventDoneError } = await db.from("billing_events").update({ processing_status: "processed", processed_at: new Date().toISOString() }).eq("stripe_event_id", event.id);
      if (eventDoneError) throw new Error(`Webhook completion record failed: ${eventDoneError.message}`);
      return new Response(JSON.stringify({ received: true }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    } catch (processingError) {
      await db.from("billing_events").update({ processing_status: "failed", error: errorMessage(processingError).slice(0, 1000) }).eq("stripe_event_id", event.id);
      throw processingError;
    }
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
