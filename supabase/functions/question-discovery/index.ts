import { enforceRateLimit, errorMessage, json, preflight, readJson, requireUser, cleanString } from "../_shared/http.ts";
import { getDefaultModelId, getTaskModel, sendChatCompletion } from "../_shared/models.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "question-discovery", 4);
    const body = await readJson(req);
    const discipline = cleanString(body.discipline, 100) || "interdisciplinary research";
    const focus = cleanString(body.focus, 900) || discipline;
    const tavilyKey = Deno.env.get("TAVILY_API_KEY") || "";
    const model = getTaskModel("research") || getDefaultModelId();
    if (!tavilyKey || !model) return json({ error: "Question discovery requires TAVILY_API_KEY and at least one configured model." }, 503);
    const search = await fetch("https://api.tavily.com/search", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_key: tavilyKey, query: `Recent research, unresolved questions, evidence gaps and new developments in ${focus}`, search_depth: "advanced", max_results: 7 }), signal: AbortSignal.timeout(35_000) });
    if (!search.ok) return json({ error: `Evidence search failed (HTTP ${search.status}).` }, 502);
    const sj = await search.json();
    const sources = (sj.results || []).map((x: any) => ({ title: String(x.title || "Source"), url: String(x.url || ""), content: String(x.content || "").slice(0, 1800), score: x.score ?? null })).filter((x: any) => x.url);
    if (!sources.length) return json({ error: "No usable source results were returned. Try a more specific focus." }, 404);
    const upstream = await sendChatCompletion(model, { temperature: 0.35, max_tokens: 1800, messages: [
      { role: "system", content: "You are AURORA's research-question curator. Based only on the supplied evidence, produce exactly 3 valuable, answerable research questions. Each must identify a concrete knowledge gap, avoid duplication, and be suitable for a structured follow-up study. Return valid JSON only: {\"questions\":[{\"question\":\"...\",\"rationale\":\"...\",\"gap\":\"...\"}]}. Do not invent citations or claim sources prove more than their excerpts support." },
      { role: "user", content: `Discipline: ${discipline}\nFocus: ${focus}\nEvidence excerpts:\n${sources.map((s: any, i: number) => `[${i+1}] ${s.title}\n${s.url}\n${s.content}`).join("\n\n")}` },
    ] }, 120_000);
    if (!upstream.ok) return json({ error: `Research model failed (HTTP ${upstream.status}).`, details: (await upstream.text()).slice(0, 400) }, 502);
    const data = await upstream.json();
    const raw = data.choices?.[0]?.message?.content || "";
    const jsonText = raw.match(/\{[\s\S]*\}/)?.[0];
    let parsed: any;
    try { parsed = JSON.parse(jsonText || ""); } catch { return json({ error: "The model did not return valid structured questions. Retry or use another research model." }, 502); }
    const questions = Array.isArray(parsed.questions) ? parsed.questions.slice(0, 3).map((q: any) => ({ question: cleanString(q.question, 600), rationale: cleanString(q.rationale, 1200), gap: cleanString(q.gap, 800) })).filter((q: any) => q.question && q.rationale) : [];
    if (!questions.length) return json({ error: "The model returned no usable research questions." }, 502);
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!supabaseUrl || !serviceRoleKey) return json({ error: "Question generation succeeded, but saving requires SUPABASE_SERVICE_ROLE_KEY in Supabase Edge Function secrets." }, 503);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const rows = questions.map((q: any) => ({ user_id: user.id, discipline, question: q.question, rationale: q.rationale, evidence_gap: q.gap, sources, status: "suggested" }));
    const { data: saved, error } = await db.from("research_questions").insert(rows).select("id,discipline,question,rationale,evidence_gap,sources,status,created_at");
    if (error) throw new Error(`Questions were generated but not saved: ${error.message}`);
    return json({ questions: saved || rows, source_count: sources.length, model, created_at: new Date().toISOString() });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
