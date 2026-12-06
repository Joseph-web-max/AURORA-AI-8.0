
import {
  enforceRateLimit,
  errorMessage,
  json,
  preflight,
  readJson,
  requireUser,
  cleanString
} from "../_shared/http.ts";

const BASE_URL = "https://apihub.agnes-ai.com";
const MODEL = "agnes-video-2.5-flash";

Deno.serve(async (req: Request) => {
  const options = preflight(req);
  if (options) return options;

  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "video-gen", 3);

    const body = await readJson(req);
    const token = Deno.env.get("AGNES_API_KEY") || "";

    if (!token) {
      return json({
        error: "AGNES_API_KEY is missing from Supabase Edge Function Secrets."
      }, 503);
    }

    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    };

    const action = String(body.action || "create");

    // CHECK VIDEO STATUS
    if (action === "get") {
      const id = cleanString(body.video_id || body.id, 150);

      if (!id || !/^[a-zA-Z0-9_-]{5,150}$/.test(id)) {
        return json({ error: "A valid video ID is required." }, 400);
      }

      const params = new URLSearchParams({
        video_id: id,
        model_name: MODEL
      });

      const response = await fetch(
        `${BASE_URL}/agnesapi?${params.toString()}`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(30000)
        }
      );

      const result: any = await response.json().catch(() => null);

      if (!response.ok) {
        return json({
          error: `Agnes status check failed (HTTP ${response.status}).`,
          details: JSON.stringify(result).slice(0, 1000)
        }, 502);
      }

      const videoUrl = result?.url || result?.video_url ||
        result?.metadata?.url || null;

      const status = String(result?.status || "processing");

      return json({
        id,
        video_id: id,
        status,
        progress: result?.progress ?? null,
        url: videoUrl,
        output: videoUrl ? [videoUrl] : null,
        error: result?.error || result?.message || null,
        provider: "agnes",
        model: MODEL
      });
    }

    // CREATE VIDEO
    const prompt = cleanString(body.prompt, 3000);

    if (!prompt) {
      return json({ error: "Video prompt is required." }, 400);
    }

    const secondsNumber = Number(body.seconds || 5);
    const seconds = Math.min(
      12,
      Math.max(4, Number.isFinite(secondsNumber) ? secondsNumber : 5)
    );

    const ratios = [
      "16:9", "9:16", "1:1",
      "4:3", "3:4", "21:9"
    ];

    const aspectRatio = ratios.includes(String(body.aspect_ratio))
      ? String(body.aspect_ratio)
      : "16:9";

    const payload = {
      model: MODEL,
      prompt,
      mode: "text",
      seconds: String(seconds),
      size: "720P",
      aspect_ratio: aspectRatio,
      n: 1
    };

    const response = await fetch(`${BASE_URL}/v1/videos`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60000)
    });

    const result: any = await response.json().catch(() => null);

    if (!response.ok) {
      return json({
        error: `Agnes video request failed (HTTP ${response.status}).`,
        details: JSON.stringify(result).slice(0, 1200)
      }, 502);
    }

    const videoId = result?.video_id || result?.id;

    if (!videoId) {
      return json({
        error: "Agnes did not return a video ID.",
        details: JSON.stringify(result).slice(0, 1000)
      }, 502);
    }

    return json({
      id: videoId,
      video_id: videoId,
      status: result?.status || "queued",
      progress: result?.progress ?? 0,
      provider: "agnes",
      model: MODEL,
      message: "Video generation task submitted successfully."
    });

  } catch (error) {
    console.error("Video generation error:", errorMessage(error));
    return json({ error: errorMessage(error) }, 500);
  }
});
      
