import {
  enforceRateLimit,
  errorMessage,
  json,
  preflight,
  readJson,
  requireUser,
  cleanString
} from "../_shared/http.ts";

const AGNES_BASE_URL = "https://apihub.agnes-ai.com";
const AGNES_MODEL = "agnes-video-2.5-flash";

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
        error: "Video generation is not configured. Add AGNES_API_KEY to Supabase Edge Function Secrets."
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

      if (!/^[a-zA-Z0-9_-]{5,150}$/.test(id)) {
        return json({ error: "A valid video ID is required." }, 400);
      }

      const query = new URLSearchParams({
        video_id: id,
        model_name: AGNES_MODEL
      });

      const r = await fetch(
        `${AGNES_BASE_URL}/agnesapi?${query.toString()}`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(30000)
        }
      );

      const result: any = await r.json().catch(() => null);

      if (!r.ok) {
        return json({
          error: `Agnes status request failed (HTTP ${r.status}).`,
          details: JSON.stringify(result).slice(0, 1000)
        }, 502);
      }

      const videoUrl = result?.url || result?.video_url ||
        result?.metadata?.url || null;

      return json({
        id,
        video_id: id,
        provider: "agnes",
        model: AGNES_MODEL,
        status: result?.status || "processing",
        progress: result?.progress ?? null,
        url: videoUrl,
        output: videoUrl ? [videoUrl] : null,
        error: result?.error || null
      });
    }

    // CREATE VIDEO
    const prompt = cleanString(body.prompt, 3000);

    if (!prompt) {
      return json({ error: "Video prompt is required." }, 400);
    }

    const secondsValue = Number(body.seconds || 5);
    const seconds = Math.min(12, Math.max(4,
      Number.isFinite(secondsValue) ? secondsValue : 5
    ));

    const allowedRatios = [
      "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"
    ];

    const aspectRatio = allowedRatios.includes(
      String(body.aspect_ratio)
    ) ? String(body.aspect_ratio) : "16:9";

    const payload = {
      model: AGNES_MODEL,
      prompt,
      mode: "text",
      seconds: String(seconds),
      size: "720P",
      aspect_ratio: aspectRatio,
      n: 1
    };

    const r = await fetch(`${AGNES_BASE_URL}/v1/videos`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60000)
    });

    const result: any = await r.json().catch(() => null);

    if (!r.ok) {
      return json({
        error: `Agnes video generation failed (HTTP ${r.status}).`,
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
      provider: "agnes",
      model: AGNES_MODEL,
      status: result?.status || "queued",
      progress: result?.progress ?? 0,
      message: "Video task submitted. Check its status to retrieve the finished video."
    });

  } catch (error) {
    console.error("Video generation error:", errorMessage(error));
    return json({ error: errorMessage(error) }, 500);
  }
});
        
