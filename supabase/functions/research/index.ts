import { enforceRateLimit, errorMessage, json, preflight, readJson, requireUser, cleanString } from "../_shared/http.ts";
import { getDefaultModelId, getTaskModel, sendChatCompletion } from "../_shared/models.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "research", 5);
    const body = await readJson(req);
    const topic = cleanString(body.topic, 1200);
    if (!topic) return json({ error: "A research topic is required." }, 400);
    const tavilyKey = Deno.env.get("TAVILY_API_KEY") || "";
    if (!tavilyKey) return json({ error: "Web research is not configured. Add TAVILY_API_KEY to Supabase Edge Function secrets." }, 503);
    const model = getTaskModel("research") || getDefaultModelId();
    if (!model) return json({ error: "Configure at least one model provider and a default or research model." }, 503);
    const searchResponse = await fetch("https://api.tavily.com/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_key: tavilyKey, query: topic, search_depth: "advanced", max_results: 8, include_answer: false, include_raw_content: false }), signal: AbortSignal.timeout(35_000) });
    if (!searchResponse.ok) return json({ error: `Tavily search failed (HTTP ${searchResponse.status}).`, details: (await searchResponse.text()).slice(0, 500) }, 502);
    const searchData = await searchResponse.json();
    const sources = (searchData.results || []).map((s: any) => ({ title: s.title, url: s.url, content: String(s.content || "").slice(0, 3000), score: s.score }));
    if (!sources.length) return json({ error: "The search provider returned no sources for this query." }, 404);
    const searchContext = sources.map((s: any, i: number) => `[${i + 1}] ${s.title}\nURL: ${s.url}\n${s.content}`).join("\n\n");
    const completion = await sendChatCompletion(model, { temperature: 0.25, max_tokens: 2400, messages: [{ role: "system", content: "You are AURORA Research. Write a careful evidence-based synthesis. Cite source notes using [1], [2], etc. Distinguish verified information, inference and uncertainty. Do not invent source claims. State when sources disagree or evidence is weak." }, { role: "user", content: `Research question: ${topic}\n\nRetrieved source notes:\n${searchContext}\n\nWrite a structured report with key findings, evidence limitations and conclusion.` }] }, 120_000);
    if (!completion.ok) return json({ error: `Model synthesis failed (HTTP ${completion.status}).`, details: (await completion.text()).slice(0, 500) }, 502);
    const c = await completion.json();
    const answer = c.choices?.[0]?.message?.content || "";
    if (!answer) return json({ error: "The model returned an empty research synthesis." }, 502);
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!serviceKey) return json({ error: "Research synthesis completed, but secure saving requires SUPABASE_SERVICE_ROLE_KEY." }, 503);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error: saveError } = await db.from("research_findings").insert({ user_id: user.id, topic, content: answer, sources });
    if (saveError) throw new Error(`Research succeeded but could not be saved to Supabase: ${saveError.message}`);
    return json({ answer, sources, retrieved: sources.length, model, created_at: new Date().toISOString() });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
