import { enforceRateLimit, errorMessage, json, preflight, readJson, requireUser, cleanString } from "../_shared/http.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "video-gen", 3);
    const body = await readJson(req);
    const token = Deno.env.get("REPLICATE_API_TOKEN") || "";
    const version = Deno.env.get("REPLICATE_MODEL_VERSION") || "";
    if (!token || !version) return json({ error: "Video generation is not configured. Set REPLICATE_API_TOKEN and REPLICATE_MODEL_VERSION (a version digest for a model accepting prompt and aspect_ratio) in Supabase secrets." }, 503);
    const action = String(body.action || "create");
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Prefer: "wait=1" };
    if (action === "get") {
      const id = cleanString(body.id, 100);
      if (!/^[a-f0-9-]{20,}$/i.test(id)) return json({ error: "A valid prediction ID is required." }, 400);
      const r = await fetch(`https://api.replicate.com/v1/predictions/${encodeURIComponent(id)}`, { headers, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) return json({ error: `Replicate status request failed (HTTP ${r.status}).`, details: (await r.text()).slice(0, 600) }, 502);
      const j = await r.json(); return json({ id: j.id, status: j.status, output: j.output, error: j.error, logs: j.logs, started_at: j.started_at, completed_at: j.completed_at });
    }
    const prompt = cleanString(body.prompt, 3000);
    if (!prompt) return json({ error: "Video prompt is required." }, 400);
    const input = { prompt, aspect_ratio: ["16:9", "9:16", "1:1"].includes(String(body.aspect_ratio)) ? body.aspect_ratio : "16:9" };
    const r = await fetch("https://api.replicate.com/v1/predictions", { method: "POST", headers, body: JSON.stringify({ version, input }), signal: AbortSignal.timeout(40_000) });
    if (!r.ok) return json({ error: `Replicate rejected the prediction (HTTP ${r.status}).`, details: (await r.text()).slice(0, 900) }, 502);
    const j = await r.json(); return json({ id: j.id, status: j.status, urls: j.urls, output: j.output });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
