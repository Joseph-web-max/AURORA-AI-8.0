
import {
  enforceRateLimit,
  errorMessage,
  json,
  preflight,
  readJson,
  requireUser,
  cleanString
} from "../_shared/http.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req);
  if (options) return options;

  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "image-gen", 4);

    const body = await readJson(req);
    const prompt = cleanString(body.prompt, 2048);

    if (!prompt) {
      return json({ error: "Image prompt is required." }, 400);
    }

    const accountId = Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "";
    const apiToken = Deno.env.get("CLOUDFLARE_API_TOKEN") || "";

    if (!accountId || !apiToken) {
      return json({
        error: "Cloudflare image generation is not configured. Check CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN."
      }, 503);
    }

    const model = "@cf/black-forest-labs/flux-1-schnell";

    const quality = String(body.quality || "medium");
    const steps =
      quality === "high" ? 8 :
      quality === "low" ? 4 : 6;

    const endpoint =
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        prompt,
        steps
      }),
      signal: AbortSignal.timeout(180_000)
    });

    const result: any = await response.json().catch(() => null);

    if (!response.ok || result?.success === false) {
      const details = JSON.stringify(
        result?.errors || result
      ).slice(0, 1000);

      return json({
        error: `Cloudflare image provider returned HTTP ${response.status}.`,
        details
      }, 502);
    }

    const image = result?.result?.image;

    if (!image || typeof image !== "string") {
      return json({
        error: "Cloudflare returned no image asset."
      }, 502);
    }

    return json({
      b64_json: image,
      revised_prompt: prompt,
      model,
      provider: "cloudflare"
    });

  } catch (error) {
    return json({
      error: errorMessage(error)
    }, 500);
  }
});
