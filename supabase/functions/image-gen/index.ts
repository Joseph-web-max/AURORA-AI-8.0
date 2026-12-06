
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
    const prompt = cleanString(body.prompt, 4000);

    if (!prompt) {
      return json({ error: "Image prompt is required." }, 400);
    }

    const openaiKey = Deno.env.get("OPENAI_API_KEY") || "";
    const accountId = Deno.env.get("CLOUDFLARE_ACCOUNT_ID") || "";
    const cloudflareToken = Deno.env.get("CLOUDFLARE_API_TOKEN") || "";

    if (!openaiKey && (!accountId || !cloudflareToken)) {
      return json({
        error: "No image provider is configured. Configure OpenAI or Cloudflare secrets."
      }, 503);
    }

    const size = [
      "1024x1024",
      "1536x1024",
      "1024x1536"
    ].includes(String(body.size))
      ? String(body.size)
      : "1024x1024";

    const quality = ["low", "medium", "high"].includes(
      String(body.quality)
    ) ? String(body.quality) : "medium";

    let openaiError = "";

    // PROVIDER 1: OPENAI
    if (openaiKey) {
      try {
        const response = await fetch(
          "https://api.openai.com/v1/images/generations",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${openaiKey}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              model: Deno.env.get("AURORA_IMAGE_MODEL") || "gpt-image-1",
              prompt,
              size,
              quality,
              n: 1
            }),
            signal: AbortSignal.timeout(180000)
          }
        );

        const result: any = await response.json().catch(() => null);

        if (response.ok) {
          const image = result?.data?.[0];

          if (image?.b64_json || image?.url) {
            return json({
              b64_json: image.b64_json,
              url: image.url,
              revised_prompt: image.revised_prompt,
              model: Deno.env.get("AURORA_IMAGE_MODEL") || "gpt-image-1",
              provider: "openai"
            });
          }

          openaiError = "OpenAI returned no image asset.";
        } else {
          openaiError = `OpenAI returned HTTP ${response.status}: ${
            JSON.stringify(result?.error || result).slice(0, 500)
          }`;
        }
      } catch (error) {
        openaiError = errorMessage(error);
      }
    }

    // PROVIDER 2: CLOUDFLARE FALLBACK
    if (accountId && cloudflareToken) {
      try {
        const model = "@cf/black-forest-labs/flux-1-schnell";

        const steps =
          quality === "high" ? 8 :
          quality === "low" ? 4 : 6;

        const endpoint =
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;

        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${cloudflareToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            prompt,
            steps
          }),
          signal: AbortSignal.timeout(180000)
        });

        const result: any = await response.json().catch(() => null);

        if (!response.ok || result?.success === false) {
          return json({
            error: "Both image providers failed.",
            openai_error: openaiError || "OpenAI was not configured.",
            cloudflare_error: JSON.stringify(
              result?.errors || result
            ).slice(0, 800),
            cloudflare_status: response.status
          }, 502);
        }

        const image = result?.result?.image;

        if (!image || typeof image !== "string") {
          return json({
            error: "Cloudflare returned no image asset.",
            openai_error: openaiError
          }, 502);
        }

        return json({
          b64_json: image,
          revised_prompt: prompt,
          model,
          provider: "cloudflare",
          fallback: true,
          openai_error: openaiError || undefined
        });

      } catch (error) {
        return json({
          error: "Both image providers failed.",
          openai_error: openaiError || "OpenAI was not configured.",
          cloudflare_error: errorMessage(error)
        }, 502);
      }
    }

    return json({
      error: "OpenAI image generation failed and Cloudflare is not configured.",
      details: openaiError
    }, 502);

  } catch (error) {
    return json({ error: errorMessage(error) }, 500);
  }
});
