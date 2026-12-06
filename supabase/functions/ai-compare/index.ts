import { enforceRateLimit, errorMessage, json, preflight, readJson, requireUser } from "../_shared/http.ts";
import { getConfiguredModelIds, sendChatCompletion } from "../_shared/models.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "ai-compare", 5);
    const body = await readJson(req);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length || messages.length > 40) return json({ error: "Provide between 1 and 40 messages." }, 400);
    const allowed = getConfiguredModelIds();
    const requested = Array.isArray(body.models) ? body.models.filter((x): x is string => typeof x === "string" && allowed.includes(x)).slice(0, 3) : [];
    const selected = [...new Set(requested.length ? requested : allowed.slice(0, 3))];
    if (selected.length < 2) return json({ error: "At least two approved model IDs are required. Configure two or more provider model IDs." }, 503);
    const results = await Promise.all(selected.map(async (model) => {
      const start = Date.now();
      try {
        const response = await sendChatCompletion(model, { messages, stream: false, temperature: Math.max(0, Math.min(Number(body.temperature) || 0.4, 2)), max_tokens: Math.max(1, Math.min(Number(body.max_tokens) || 1800, 4096)) });
        const elapsed = Date.now() - start;
        if (!response.ok) return { model, ok: false, latency_ms: elapsed, error: `HTTP ${response.status}: ${(await response.text()).slice(0, 350)}` };
        const data = await response.json();
        const content = data.choices?.[0]?.message?.content || "";
        if (!content) return { model, ok: false, latency_ms: elapsed, error: "The model returned an empty answer." };
        return { model, ok: true, latency_ms: elapsed, content };
      } catch (error) { return { model, ok: false, latency_ms: Date.now() - start, error: errorMessage(error) }; }
    }));
    try {
      const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
      if (service) {
        const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
        const db = createClient(Deno.env.get("SUPABASE_URL")!, service, { auth: { persistSession: false } });
        await db.from("model_request_logs").insert(results.map((r) => ({ user_id: user.id, model: r.model, task_type: "comparison", status: r.ok ? "success" : "failed", latency_ms: r.latency_ms, fallback_used: false, error_code: r.ok ? null : "comparison_failed" })));
      }
    } catch (error) { console.warn("Could not store comparison telemetry:", errorMessage(error)); }
    return json({ results, successful: results.filter((r) => r.ok).length, total: results.length, note: "These are independent model responses from configured providers. AURORA has not automatically verified factual accuracy." });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
