import { enforceRateLimit, errorMessage, json, preflight, requireUser } from "../_shared/http.ts";
import { getConfiguredModelIds, getDefaultModelId, sendChatCompletion } from "../_shared/models.ts";

const checks = [
  { name: "Arithmetic: 19 × 23", prompt: "Calculate 19 multiplied by 23. Give the result clearly.", expected: (s: string) => /\b437\b/.test(s) },
  { name: "Kenya: capital city", prompt: "What is the capital city of Kenya? Answer with the city name.", expected: (s: string) => /\bnairobi\b/i.test(s) },
  { name: "Economics: opportunity cost", prompt: "In one sentence, define opportunity cost and explain the next-best alternative.", expected: (s: string) => /opportunity\s+cost/i.test(s) && /alternative/i.test(s) },
  { name: "Coding: function rubric", prompt: "Write a JavaScript function named addNumbers(a, b) that returns a + b. Output code only.", expected: (s: string) => /addNumbers/.test(s) && /return/.test(s) && /function|=>/.test(s) },
];

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "model-evaluate", 1);
    const defaultModel = getDefaultModelId();
    if (!defaultModel) return json({ error: "Configure at least one provider and default model first." }, 503);
    const candidates = [...new Set([defaultModel, ...getConfiguredModelIds()])].slice(0, 3);
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!serviceKey) return json({ error: "Set SUPABASE_SERVICE_ROLE_KEY in Supabase Edge Function secrets to securely save evaluation history." }, 503);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const results = [];
    const started = Date.now();
    for (const model of candidates) {
      const modelStarted = Date.now();
      const tests = await Promise.all(checks.map(async (check) => {
        const testStarted = Date.now();
        try {
          const response = await sendChatCompletion(model, { messages: [{ role: "user", content: check.prompt }], temperature: 0, max_tokens: 256, stream: false }, 20_000);
          if (!response.ok) throw new Error(`Provider HTTP ${response.status}: ${(await response.text()).slice(0, 160)}`);
          const data = await response.json();
          const raw = data.choices?.[0]?.message?.content;
          const answer = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map((x: any) => x.text || "").join(" ") : "";
          return { name: check.name, passed: check.expected(answer), latency_ms: Date.now() - testStarted, answer_preview: answer.slice(0, 500) };
        } catch (error) { return { name: check.name, passed: false, latency_ms: Date.now() - testStarted, error: errorMessage(error).slice(0, 300) }; }
      }));
      const passed = tests.filter((x) => x.passed).length;
      const score = Math.round((passed / checks.length) * 10000) / 100;
      const duration = Date.now() - modelStarted;
      const result = { model, total_tests: checks.length, passed_tests: passed, score, duration_ms: duration, tests };
      results.push(result);
      const { error } = await db.from("model_evaluations").insert({ user_id: user.id, model, total_tests: checks.length, passed_tests: passed, score, duration_ms: duration, details: tests });
      if (error) throw new Error(`Could not save model evaluation for ${model}: ${error.message}`);
    }
    return json({ results, test_count: checks.length, duration_ms: Date.now() - started, scoring_note: "Keyword/answer smoke checks only. This is not a comprehensive quality, safety or reasoning benchmark.", evaluated_at: new Date().toISOString() });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
