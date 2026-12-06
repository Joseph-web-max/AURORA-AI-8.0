import { enforceRateLimit, errorMessage, json, preflight, readJson, requireUser, cleanString } from "../_shared/http.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "image-gen", 4);
    const body = await readJson(req);
    const prompt = cleanString(body.prompt, 4000);
    if (!prompt) return json({ error: "Image prompt is required." }, 400);
    const key = Deno.env.get("OPENAI_API_KEY") || "";
    if (!key) return json({ error: "Image generation is not configured. Add OPENAI_API_KEY to Supabase Edge Function secrets." }, 503);
    const size = ["1024x1024", "1536x1024", "1024x1536"].includes(String(body.size)) ? String(body.size) : "1024x1024";
    const quality = ["low", "medium", "high"].includes(String(body.quality)) ? String(body.quality) : "medium";
    const r = await fetch("https://api.openai.com/v1/images/generations", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: Deno.env.get("AURORA_IMAGE_MODEL") || "gpt-image-1", prompt, size, quality, n: 1 }), signal: AbortSignal.timeout(180_000) });
    if (!r.ok) return json({ error: `Image provider returned HTTP ${r.status}.`, details: (await r.text()).slice(0, 1000) }, 502);
    const result = await r.json();
    const image = result.data?.[0];
    if (!image?.b64_json && !image?.url) return json({ error: "The image provider returned no image asset." }, 502);
    return json({ b64_json: image.b64_json, url: image.url, revised_prompt: image.revised_prompt, model: Deno.env.get("AURORA_IMAGE_MODEL") || "gpt-image-1" });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
