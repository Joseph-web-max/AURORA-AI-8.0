import { errorMessage, json, preflight, requireUser, enforceRateLimit } from "../_shared/http.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "training-status", 20);
    const url = Deno.env.get("SUPABASE_URL") || "";
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!url || !serviceKey) return json({ error: "Server-side Supabase service configuration is incomplete." }, 503);
    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2.49.1");
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const trainer = (Deno.env.get("AURORA_TRAINER_BASE_URL") || "").replace(/\/$/, "");
    const token = Deno.env.get("AURORA_TRAINER_API_KEY") || "";
    const { data: jobs, error } = await db.from("training_jobs").select("*").eq("user_id", user.id).order("created_at", { ascending: false }).limit(30);
    if (error) throw new Error(error.message);

    if (trainer && token) {
      for (const job of jobs || []) {
        if (!["queued", "submitted", "running"].includes(job.status) || !job.worker_job_id) continue;
        try {
          const response = await fetch(`${trainer}/v1/jobs/${encodeURIComponent(job.worker_job_id)}`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(10_000),
          });
          if (!response.ok) continue;
          const state = await response.json();
          const allowedStatuses = ["queued", "running", "completed", "failed", "cancelled"];
          const status = allowedStatuses.includes(state.status) ? state.status : job.status;
          const progress = Math.min(100, Math.max(0, Number(state.progress) || 0));
          const patch: Record<string, unknown> = { status, progress, updated_at: new Date().toISOString(), worker_heartbeat_at: new Date().toISOString() };
          if (status === "running" && !job.started_at) patch.started_at = new Date().toISOString();
          if (["completed", "failed", "cancelled"].includes(status)) patch.completed_at = new Date().toISOString();
          if (state.error) patch.error = String(state.error).slice(0, 1200);
          if (state.result && typeof state.result === "object") patch.result = state.result;
          await db.from("training_jobs").update(patch).eq("id", job.id).eq("user_id", user.id);

          if (status === "completed" && state.result?.artifact_uri) {
            const name = `Aurora ${job.job_type === "pretrain_small" ? "Scratch Model" : "Fine-tuned Model"} ${String(job.id).slice(0, 8)}`;
            const version = "1.0.0";
            const artifact = {
              owner_id: user.id,
              training_job_id: job.id,
              name,
              version,
              artifact_uri: String(state.result.artifact_uri),
              base_model: job.base_model,
              model_type: state.result.model_type === "from_scratch" ? "from_scratch" : "fine_tuned",
              evaluation: { training_metrics: state.result.training_metrics || {}, dataset_sha256: state.result.dataset_sha256 || null, notes: state.result.notes || "Evaluation and human approval required before production use." },
              approved: false,
            };
            const { error: artifactError } = await db.from("model_artifacts").upsert(artifact, { onConflict: "owner_id,name,version" });
            if (artifactError) console.error("Could not register trained model artifact:", artifactError.message);
          }
        } catch (error) {
          console.warn("Training status refresh failed for job", job.id, errorMessage(error));
        }
      }
    }
    const { data: refreshedJobs, error: refreshError } = await db.from("training_jobs").select("*").eq("user_id", user.id).order("created_at", { ascending: false }).limit(30);
    if (refreshError) throw new Error(refreshError.message);
    const { data: artifacts, error: artifactListError } = await db.from("model_artifacts").select("id,name,version,artifact_uri,base_model,model_type,evaluation,approved,created_at,training_job_id").eq("owner_id", user.id).order("created_at", { ascending: false }).limit(30);
    if (artifactListError) throw new Error(artifactListError.message);
    return json({ jobs: refreshedJobs || [], artifacts: artifacts || [], worker_configured: Boolean(trainer && token), training_modes: ["sft", "pretrain_small"] });
  } catch (error) {
    return json({ error: errorMessage(error) }, 500);
  }
});
