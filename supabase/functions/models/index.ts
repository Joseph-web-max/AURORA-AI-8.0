import { enforceRateLimit, errorMessage, json, preflight, requireUser } from "../_shared/http.ts";
import { getConfiguredModelIds, getDefaultModelId, getModelRegistry } from "../_shared/models.ts";

Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "models", 60);
    if (!getDefaultModelId() || !getConfiguredModelIds().length) return json({ error: "No model provider configured. Configure AURORA_PROVIDER_IDS and provider secrets, or the legacy AURORA_MODEL_* secrets." }, 503);
    const registry = await getModelRegistry();
    return json({ ...registry, default_model: getDefaultModelId(), checked_at: new Date().toISOString(), allow_list_required_for_additional_models: true });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
