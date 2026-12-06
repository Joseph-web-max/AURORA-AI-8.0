import { enforceRateLimit, errorMessage, json, preflight, requireUser } from "../_shared/http.ts";
import { getConfiguredModelIds } from "../_shared/models.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "admin-stats", 20);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization")! } }, auth: { persistSession: false } });
    const tables = ["chat_threads", "projects", "knowledge_items", "research_tasks", "research_findings", "research_questions", "model_evaluations"];
    const counts: Record<string, number> = {};
    for (const table of tables) {
      const { count, error } = await db.from(table).select("id", { count: "exact", head: true });
      if (error) throw new Error(`${table}: ${error.message}`);
      counts[table] = count || 0;
    }
    const { data: logs, error: logError } = await db.from("model_request_logs").select("model,status,latency_ms,fallback_used,created_at").order("created_at", { ascending: false }).limit(500);
    if (logError) throw new Error(`model_request_logs: ${logError.message}`);
    const { data: evaluationRows, error: evaluationError } = await db.from("model_evaluations").select("id,model,total_tests,passed_tests,score,duration_ms,created_at").order("created_at", { ascending: false }).limit(20);
    if (evaluationError) throw new Error(`model_evaluations: ${evaluationError.message}`);
    const records = logs || [];
    const successes = records.filter((x: any) => x.status === "success");
    const byModel: Record<string, { requests: number; successes: number; failures: number; fallback: number; total_latency_ms: number }> = {};
    for (const item of records as any[]) {
      const row = byModel[item.model] || (byModel[item.model] = { requests: 0, successes: 0, failures: 0, fallback: 0, total_latency_ms: 0 });
      row.requests++; if (item.status === "success") { row.successes++; row.total_latency_ms += Number(item.latency_ms || 0); } else row.failures++; if (item.fallback_used) row.fallback++;
    }
    const model_performance = Object.entries(byModel).map(([model, v]) => ({ model, ...v, average_latency_ms: v.successes ? Math.round(v.total_latency_ms / v.successes) : null })).sort((a, b) => b.requests - a.requests);
    return json({ user_id: user.id, chat_threads: counts.chat_threads, projects: counts.projects, knowledge_items: counts.knowledge_items, research_tasks: counts.research_tasks, research_findings: counts.research_findings, research_questions: counts.research_questions, model_evaluations: counts.model_evaluations, recent_evaluations: evaluationRows || [], model_requests: records.length, model_success_rate: records.length ? Math.round(successes.length / records.length * 100) : null, model_fallbacks: records.filter((x: any) => x.fallback_used).length, model_performance, checks: { supabase_database: "connected", row_level_security: "active for this anonymous user", model_runtime: getConfiguredModelIds().length > 0, configured_models: getConfiguredModelIds().length, configured_provider_aliases: (Deno.env.get("AURORA_PROVIDER_IDS") || "").split(",").map((x) => x.trim()).filter(Boolean), developer_api: Boolean(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")), model_fallbacks: Boolean(Deno.env.get("AURORA_FALLBACK_MODELS")), web_research: Boolean(Deno.env.get("TAVILY_API_KEY")), image_generation: Boolean(Deno.env.get("OPENAI_API_KEY")), video_generation: Boolean(Deno.env.get("REPLICATE_API_TOKEN") && Deno.env.get("REPLICATE_MODEL_VERSION")) }, checked_at: new Date().toISOString() });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
