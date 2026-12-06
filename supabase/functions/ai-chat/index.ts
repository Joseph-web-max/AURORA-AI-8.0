import { corsHeaders, enforceRateLimit, errorMessage, json, preflight, readJson, requireUser } from "../_shared/http.ts";
import { getConfiguredModelIds, getDefaultModelId, getTaskModel, resolveModel, sendChatCompletion } from "../_shared/models.ts";

function csv(value: string): string[] { return value.split(",").map((x) => x.trim()).filter(Boolean); }
function routeKey(task: unknown): string {
  const value = typeof task === "string" ? task.toLowerCase() : "general";
  return ["reasoning", "coding", "research", "fast", "general"].includes(value) ? value : "general";
}
async function recordUsage(userId: string, model: string, task: string, status: string, latency: number, fallback: boolean, errorCode: string | null) {
  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !serviceKey) return;
  try {
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    await db.from("model_request_logs").insert({ user_id: userId, model, task_type: task, status, latency_ms: latency, fallback_used: fallback, error_code: errorCode });
  } catch (error) { console.warn("AURORA model telemetry could not be recorded:", errorMessage(error)); }
}

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "ai-chat", 30);
    const body = await readJson(req);
    const configured = getConfiguredModelIds();
    const defaultModel = getDefaultModelId();
    if (!defaultModel || !resolveModel(defaultModel)) return json({ error: "No usable model is configured. Set AURORA_MODEL_NAME and provider credentials, or configure AURORA_PROVIDER_IDS with provider model allow-lists." }, 503);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length || messages.length > 60) return json({ error: "Provide between 1 and 60 chat messages." }, 400);
    const task = routeKey(body.task_type);
    const fallbackModels = csv(Deno.env.get("AURORA_FALLBACK_MODELS") || "");
    const allowed = new Set(configured);
    const requested = typeof body.model === "string" ? body.model.trim() : "";
    if (requested && !["__auto__", "__compare__"].includes(requested) && !allowed.has(requested)) {
      return json({ error: "Requested model is not in the server-side allow-list. Configure the provider's AURORA_PROVIDER_<ALIAS>_MODELS or AURORA_MODELS secret." }, 403);
    }
    if (requested === "__compare__") return json({ error: "Use the ai-compare function for multi-model comparison." }, 400);
    const taskModel = getTaskModel(task);
    const primary = requested && requested !== "__auto__" ? requested : (taskModel && allowed.has(taskModel) ? taskModel : defaultModel);
    const candidates = [...new Set([primary, defaultModel, ...fallbackModels])].filter((id) => allowed.has(id) && resolveModel(id));
    if (!candidates.length) return json({ error: "No configured model candidates passed the server allow-list check." }, 503);
    const payloadBase: Record<string, unknown> = {
      messages,
      stream: body.stream === true,
      max_tokens: Math.max(1, Math.min(Number(body.max_tokens) || 2048, 8192)),
      temperature: Math.max(0, Math.min(Number(body.temperature) || 0.65, 2)),
    };
    let lastError = "No model candidate was available.";
    for (let i = 0; i < candidates.length; i++) {
      const model = candidates[i];
      const started = Date.now();
      try {
        const upstream = await sendChatCompletion(model, payloadBase, 180_000);
        if (!upstream.ok) {
          const detail = (await upstream.text()).slice(0, 500);
          lastError = `Model ${model} returned HTTP ${upstream.status}${detail ? `: ${detail}` : "."}`;
          await recordUsage(user.id, model, task, "failed", Date.now() - started, i > 0, `upstream_${upstream.status}`);
          if (upstream.status < 500 && ![401, 403, 404, 408, 409, 425, 429].includes(upstream.status)) break;
          continue;
        }
        const selected = resolveModel(model)!;
        const elapsed = Date.now() - started;
        const usedFallback = i > 0;
        if (body.stream === true) {
          if (!upstream.body) return json({ error: "Model provider returned no streaming body." }, 502);
          const streamHeaders = { ...corsHeaders, "Access-Control-Expose-Headers": "X-Aurora-Model, X-Aurora-Provider, X-Aurora-Fallback", "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no", "X-Aurora-Model": model, "X-Aurora-Provider": selected.provider, "X-Aurora-Fallback": String(usedFallback) };
          // Stream usage is logged after the response is accepted upstream; this is not proof that a client consumed it fully.
          await recordUsage(user.id, model, task, "success", elapsed, usedFallback, null);
          return new Response(upstream.body, { status: 200, headers: streamHeaders });
        }
        const data = await upstream.json();
        await recordUsage(user.id, model, task, "success", elapsed, usedFallback, null);
        return new Response(JSON.stringify({ ...data, aurora: { selected_model: model, provider: selected.provider, fallback_used: usedFallback, latency_ms: elapsed, task_type: task } }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Aurora-Model": model, "X-Aurora-Provider": selected.provider, "X-Aurora-Fallback": String(usedFallback) },
        });
      } catch (error) {
        lastError = `${model}: ${errorMessage(error)}`;
        await recordUsage(user.id, model, task, "failed", Date.now() - started, i > 0, "network_or_timeout");
      }
    }
    return json({ error: "All configured AURORA model candidates failed.", details: lastError, attempted_models: candidates }, 502);
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
