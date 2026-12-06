import { errorMessage, json, preflight, readJson, requireUser, enforceRateLimit } from "../_shared/http.ts";

const DEFAULT_TRAINING_MODELS = [
  "Qwen/Qwen2.5-0.5B-Instruct",
  "TinyLlama/TinyLlama-1.1B-Chat-v1.0",
  "aurora-small-transformer-from-scratch",
];

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    if (req.method !== "POST") return json({ error: "Use POST to submit a training job." }, 405);
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "training-jobs", 3);
    const body = await readJson(req);
    const action = typeof body.action === "string" ? body.action : "create";
    const url = Deno.env.get("SUPABASE_URL") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!url || !serviceKey) return json({ error: "Server-side Supabase service configuration is incomplete." }, 503);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

    if (action === "cancel") {
      const jobId = typeof body.job_id === "string" ? body.job_id : "";
      if (!/^[0-9a-f-]{36}$/i.test(jobId)) return json({ error: "A valid training job ID is required." }, 400);
      const { data: existing, error: lookupError } = await db.from("training_jobs").select("id,status,worker_job_id").eq("id", jobId).eq("user_id", user.id).maybeSingle();
      if (lookupError) throw new Error(lookupError.message);
      if (!existing) return json({ error: "Training job not found in this account." }, 404);
      if (["completed", "failed", "cancelled"].includes(existing.status)) return json({ job_id: jobId, status: existing.status, note: "Training job is already in a terminal state." });
      const trainer = (Deno.env.get("AURORA_TRAINER_BASE_URL") || "").replace(/\/$/, "");
      const token = Deno.env.get("AURORA_TRAINER_API_KEY") || "";
      if (!trainer || !token || !existing.worker_job_id) return json({ error: "The job is not linked to an active training worker. Retry after the worker connection is restored." }, 503);
      const response = await fetch(`${trainer}/v1/jobs/${encodeURIComponent(existing.worker_job_id)}/cancel`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
      const state = await response.json().catch(() => ({}));
      if (!response.ok) return json({ error: state.detail || `Worker rejected cancellation (HTTP ${response.status}).` }, 502);
      await db.from("training_jobs").update({ status: "cancelled", error: "Cancellation requested by owner", updated_at: new Date().toISOString() }).eq("id", jobId).eq("user_id", user.id);
      return json({ job_id: jobId, status: "cancelled", worker: state });
    }

    const type = body.job_type === "pretrain_small" ? "pretrain_small" : body.job_type === "sft" ? "sft" : "";
    if (action !== "create" || !type) return json({ error: "action must be create or cancel; job_type must be sft or pretrain_small." }, 400);
    const allowed = (Deno.env.get("AURORA_TRAINING_BASE_MODELS") || DEFAULT_TRAINING_MODELS.join(",")).split(",").map((x) => x.trim()).filter(Boolean);
    const base = typeof body.base_model === "string" ? body.base_model.trim() : "";
    if (!allowed.includes(base)) return json({ error: "Base model is not on the server-side training allow-list." }, 403);
    if (type === "pretrain_small" && base !== "aurora-small-transformer-from-scratch") return json({ error: "Choose the small from-scratch model profile for pretraining." }, 400);
    if (type === "sft" && base === "aurora-small-transformer-from-scratch") return json({ error: "SFT requires an existing pretrained base model." }, 400);
    if (body.consent_attested !== true) return json({ error: "Confirm that the dataset is lawfully obtained, rights-cleared and permitted for model training." }, 400);

    const trainer = (Deno.env.get("AURORA_TRAINER_BASE_URL") || "").replace(/\/$/, "");
    const token = Deno.env.get("AURORA_TRAINER_API_KEY") || "";
    if (!trainer || !token) return json({ error: "GPU training worker is not configured. Deploy training-worker and set AURORA_TRAINER_BASE_URL and AURORA_TRAINER_API_KEY in Supabase Edge Function secrets." }, 503);
    if (!trainer.startsWith("https://")) return json({ error: "Training worker URL must use HTTPS." }, 503);

    const datasetId = typeof body.dataset_id === "string" ? body.dataset_id : "";
    if (!/^[0-9a-f-]{36}$/i.test(datasetId)) return json({ error: "Select a dataset uploaded to Aurora Neural Lab." }, 400);
    const { data: dataset, error: datasetError } = await db.from("training_datasets")
      .select("id,user_id,name,storage_path,format,consent_attested,row_count")
      .eq("id", datasetId).eq("user_id", user.id).maybeSingle();
    if (datasetError) throw new Error(datasetError.message);
    if (!dataset) return json({ error: "Dataset was not found in this workspace." }, 404);
    if (dataset.consent_attested !== true) return json({ error: "This dataset has not been attested for training." }, 403);
    if (!dataset.storage_path.startsWith(`${user.id}/`) || dataset.storage_path.includes("..")) return json({ error: "Dataset storage path is outside your private folder." }, 403);

    const { data: signed, error: signError } = await db.storage.from("aurora-training").createSignedUrl(dataset.storage_path, 300);
    if (signError || !signed?.signedUrl) throw new Error(`Could not create a short-lived dataset URL: ${signError?.message || "unknown storage error"}`);

    const epochs = Math.min(Math.max(Number(body.epochs) || 1, 1), 3);
    const maxSteps = Math.min(Math.max(Number(body.max_steps) || 100, 10), 1000);
    const { data: job, error: insertError } = await db.from("training_jobs").insert({
      user_id: user.id,
      dataset_id: dataset.id,
      job_type: type,
      base_model: base,
      status: "queued",
      progress: 0,
      config: { epochs, max_steps: maxSteps, dataset_name: dataset.storage_path.split("/").pop() || dataset.name, dataset_format: dataset.format },
    }).select("id").single();
    if (insertError) throw new Error(insertError.message);

    const upstream = await fetch(`${trainer}/v1/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        job_id: job.id,
        owner_id: user.id,
        job_type: type,
        base_model: base,
        epochs,
        max_steps: maxSteps,
        dataset_url: signed.signedUrl,
        dataset_path: dataset.storage_path,
        dataset_name: dataset.storage_path.split("/").pop() || dataset.name,
        consent_attested: true,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const payload = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      await db.from("training_jobs").update({ status: "failed", error: `Training worker HTTP ${upstream.status}: ${String(payload.detail || payload.error || "Request rejected").slice(0, 700)}` }).eq("id", job.id).eq("user_id", user.id);
      return json({ error: payload.detail || payload.error || `Training worker rejected the job (HTTP ${upstream.status}).`, job_id: job.id }, 502);
    }
    await db.from("training_jobs").update({ status: "submitted", worker_job_id: payload.job_id || job.id, progress: Number(payload.progress) || 0 }).eq("id", job.id).eq("user_id", user.id);
    return json({ job_id: job.id, status: "submitted", worker: payload, note: "A real GPU worker accepted the job. Training progress and the resulting artifact are recorded through Neural Lab." }, 202);
  } catch (error) {
    return json({ error: errorMessage(error) }, 500);
  }
});
