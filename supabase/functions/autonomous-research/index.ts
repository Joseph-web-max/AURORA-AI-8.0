import { errorMessage, json, preflight } from "../_shared/http.ts";
import { getDefaultModelId, getTaskModel, sendChatCompletion } from "../_shared/models.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const expected = Deno.env.get("CRON_SECRET") || "";
    const received = req.headers.get("x-aurora-cron-secret") || "";
    if (!expected || received !== expected) return json({ error: "Unauthorized scheduled research request." }, 401);
    if (Deno.env.get("AURORA_RESEARCH_ENABLED") !== "true") return json({ status: "paused", message: "Set AURORA_RESEARCH_ENABLED=true to enable scheduled research." }, 200);
    const tavilyKey = Deno.env.get("TAVILY_API_KEY") || "";
    const model = getTaskModel("research") || getDefaultModelId();
    if (!tavilyKey || !model) return json({ error: "Research and model secrets are not fully configured." }, 503);
    const topics = (Deno.env.get("AURORA_RESEARCH_TOPICS") || "economic development,agriculture,mathematics,computer science,public health,renewable energy,robotics,education").split(",").map(x => x.trim()).filter(Boolean);
    const topic = topics[Math.floor(Date.now() / 86400000) % topics.length];
    const search = await fetch("https://api.tavily.com/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_key: tavilyKey, query: `Recent evidence, research gaps and open questions in ${topic}`, search_depth: "advanced", max_results: 6 }), signal: AbortSignal.timeout(30000) });
    if (!search.ok) throw new Error(`Tavily returned HTTP ${search.status}`);
    const sj = await search.json();
    const sources = (sj.results || []).map((x: any) => ({ title: x.title, url: x.url, content: String(x.content || "").slice(0, 1800) }));
    const completion = await sendChatCompletion(model, { temperature: 0.25, max_tokens: 1800, messages: [{ role: "system", content: "You are an autonomous research assistant. Propose one useful, answerable research question based only on the evidence supplied, provide a concise evidence note, identify one knowledge gap and list source references. Do not invent facts." }, { role: "user", content: `Discipline: ${topic}\nEvidence:\n${sources.map((s: any,i: number)=>`[${i+1}] ${s.title}\n${s.url}\n${s.content}`).join("\n\n")}` }] }, 120_000);
    if (!completion.ok) throw new Error(`Model returned HTTP ${completion.status}`);
    const cj = await completion.json(); const result = cj.choices?.[0]?.message?.content || "";
    if (!result) throw new Error("Model returned no research output.");
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { error } = await db.from("autonomous_runs").insert({ topic, result, sources, model, status: "completed" });
    if (error) throw error;
    return json({ status: "completed", topic, result, sources_count: sources.length, created_at: new Date().toISOString() });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
