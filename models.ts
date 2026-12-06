/**
 * AURORA AI 8.0 universal provider gateway.
 * Supported wire protocols: OpenAI Chat Completions-compatible, Anthropic Messages,
 * and Google Gemini generateContent. Provider configuration and credentials are
 * read only from Supabase Edge Function secrets; clients can select only allow-listed IDs.
 */
export type ProviderProtocol = "openai" | "anthropic" | "gemini" | "mistral";
export type ModelTarget = {
  id: string;
  model: string;
  provider: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
};

type ProviderConfig = {
  alias: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  protocol: ProviderProtocol;
};

const csv = (value: string) => value.split(",").map((item) => item.trim()).filter(Boolean);
const trimBase = (value: string) => value.trim().replace(/\/+$/, "");
const safeAlias = (value: string) => value.toUpperCase().replace(/[^A-Z0-9_]/g, "");
const protocolFor = (alias: string, explicit: string): ProviderProtocol => {
  const p = explicit.trim().toLowerCase();
  if (p === "anthropic" || p === "gemini" || p === "openai" || p === "mistral") return p;
  if (alias === "ANTHROPIC" || alias === "CLAUDE") return "anthropic";
  if (alias === "GEMINI" || alias === "GOOGLE") return "gemini";
  if (alias === "MISTRAL") return "mistral";
  return "openai";
};

function providerAliases(): string[] {
  return [...new Set(csv(Deno.env.get("AURORA_PROVIDER_IDS") || "").map(safeAlias).filter(Boolean))];
}

function providerConfig(aliasInput: string): ProviderConfig {
  const alias = safeAlias(aliasInput);
  const prefix = `AURORA_PROVIDER_${alias}_`;
  const defaults: Record<string, string> = {
    OPENAI: "https://api.openai.com/v1",
    ANTHROPIC: "https://api.anthropic.com/v1",
    CLAUDE: "https://api.anthropic.com/v1",
    GEMINI: "https://generativelanguage.googleapis.com/v1beta",
    GOOGLE: "https://generativelanguage.googleapis.com/v1beta",
    DEEPSEEK: "https://api.deepseek.com",
    MISTRAL: "https://api.mistral.ai/v1",
  };
  return {
    alias: alias.toLowerCase(),
    baseUrl: trimBase(Deno.env.get(`${prefix}BASE_URL`) || defaults[alias] || ""),
    apiKey: Deno.env.get(`${prefix}API_KEY`) || "",
    models: csv(Deno.env.get(`${prefix}MODELS`) || ""),
    protocol: protocolFor(alias, Deno.env.get(`${prefix}PROTOCOL`) || ""),
  };
}

function legacyConfig() {
  return {
    baseUrl: trimBase(Deno.env.get("AURORA_MODEL_BASE_URL") || ""),
    apiKey: Deno.env.get("AURORA_MODEL_API_KEY") || "",
  };
}

function isSecureEndpoint(baseUrl: string, provider: string): boolean {
  try {
    const url = new URL(baseUrl);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && Deno.env.get("AURORA_ALLOW_INSECURE_LOCAL") === "true";
  } catch {
    return false;
  }
}

export function getDefaultModelId(): string {
  const configured = Deno.env.get("AURORA_MODEL_NAME") || "";
  if (configured && resolveModel(configured)) return configured;
  const first = providerAliases().map(providerConfig).find((p) => p.baseUrl && p.models.length && (p.apiKey || p.alias === "local") && isSecureEndpoint(p.baseUrl, p.alias));
  return first ? `${first.alias}/${first.models[0]}` : "";
}

export function getTaskModel(task: string): string {
  return Deno.env.get(`AURORA_MODEL_${task.toUpperCase()}`) || "";
}

export function getConfiguredModelIds(): string[] {
  const ids: string[] = [];
  for (const alias of providerAliases()) {
    const p = providerConfig(alias);
    if (p.baseUrl && p.models.length && (p.apiKey || p.alias === "local") && isSecureEndpoint(p.baseUrl, p.alias)) {
      ids.push(...p.models.map((model) => `${p.alias}/${model}`));
    }
  }
  const legacy = legacyConfig();
  if (legacy.baseUrl && isSecureEndpoint(legacy.baseUrl, "legacy")) {
    ids.push(
      Deno.env.get("AURORA_MODEL_NAME") || "",
      ...csv(Deno.env.get("AURORA_MODELS") || ""),
      ...csv(Deno.env.get("AURORA_FALLBACK_MODELS") || ""),
      ...["REASONING", "CODING", "RESEARCH", "FAST"].map((k) => Deno.env.get(`AURORA_MODEL_${k}`) || ""),
    );
  }
  return [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
}

export function resolveModel(modelId: string): ModelTarget | null {
  const id = modelId.trim();
  if (!id) return null;
  const slash = id.indexOf("/");
  if (slash > 0) {
    const alias = safeAlias(id.slice(0, slash));
    if (providerAliases().includes(alias)) {
      const p = providerConfig(alias);
      const model = id.slice(slash + 1);
      if (p.baseUrl && p.models.includes(model) && isSecureEndpoint(p.baseUrl, p.alias)) {
        return { id, model, provider: p.alias, protocol: p.protocol, baseUrl: p.baseUrl, apiKey: p.apiKey };
      }
      return null;
    }
  }
  const legacy = legacyConfig();
  const legacyAllowed = new Set([
    Deno.env.get("AURORA_MODEL_NAME") || "",
    ...csv(Deno.env.get("AURORA_MODELS") || ""),
    ...csv(Deno.env.get("AURORA_FALLBACK_MODELS") || ""),
    ...["REASONING", "CODING", "RESEARCH", "FAST"].map((k) => Deno.env.get(`AURORA_MODEL_${k}`) || ""),
  ]);
  return legacy.baseUrl && isSecureEndpoint(legacy.baseUrl, "legacy") && legacyAllowed.has(id)
    ? { id, model: id, provider: "legacy", protocol: "openai", ...legacy }
    : null;
}

function asText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part: any) => typeof part === "string" ? part : (part?.text || part?.content || "")).filter(Boolean).join("\n");
  return "";
}

function toAnthropicMessages(messages: any[]) {
  const system = messages.filter((m) => m?.role === "system").map((m) => asText(m.content)).filter(Boolean).join("\n\n");
  const turns = messages.filter((m) => m?.role !== "system").map((m) => ({
    role: m?.role === "assistant" ? "assistant" : "user",
    content: asText(m?.content),
  })).filter((m) => m.content.length > 0);
  return { system, messages: turns };
}

function toGeminiContents(messages: any[]) {
  const system = messages.filter((m) => m?.role === "system").map((m) => asText(m.content)).filter(Boolean).join("\n\n");
  const contents = messages.filter((m) => m?.role !== "system").map((m) => ({
    role: m?.role === "assistant" ? "model" : "user",
    parts: [{ text: asText(m?.content) }],
  })).filter((m) => m.parts[0].text.length > 0);
  return { system, contents };
}

function buildProviderRequest(target: ModelTarget, payload: Record<string, unknown>) {
  const messages = Array.isArray(payload.messages) ? payload.messages as any[] : [];
  const stream = payload.stream === true;
  const maxTokens = Math.max(1, Math.min(Number(payload.max_tokens) || 2048, 8192));
  const temperature = Math.max(0, Math.min(Number(payload.temperature) || 0.65, 2));
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let url = "";
  let body: Record<string, unknown>;

  if (target.protocol === "anthropic") {
    url = `${target.baseUrl}/messages`;
    if (target.apiKey) headers["x-api-key"] = target.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    const converted = toAnthropicMessages(messages);
    body = { model: target.model, max_tokens: maxTokens, temperature, messages: converted.messages, stream };
    if (converted.system) body.system = converted.system;
  } else if (target.protocol === "gemini") {
    const converted = toGeminiContents(messages);
    url = `${target.baseUrl}/models/${encodeURIComponent(target.model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
    if (target.apiKey) headers["x-goog-api-key"] = target.apiKey;
    body = { contents: converted.contents, generationConfig: { maxOutputTokens: maxTokens, temperature } };
    if (converted.system) body.systemInstruction = { parts: [{ text: converted.system }] };
  } else {
    // OpenAI, DeepSeek, Mistral native chat-completions, and local inference servers
    // all accept this common messages payload. Mistral's native API is /v1/chat/completions.
    url = `${target.baseUrl}/chat/completions`;
    if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
    body = { ...payload, model: target.model, stream };
  }
  return { url, headers, body };
}

function normalizeAnthropic(body: any, model: string) {
  const content = Array.isArray(body?.content) ? body.content.filter((x: any) => x?.type === "text").map((x: any) => x.text || "").join("") : "";
  return {
    id: body?.id || `aurora_${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body?.model || model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: body?.stop_reason || "stop" }],
    usage: { prompt_tokens: body?.usage?.input_tokens || 0, completion_tokens: body?.usage?.output_tokens || 0, total_tokens: (body?.usage?.input_tokens || 0) + (body?.usage?.output_tokens || 0) },
  };
}

function normalizeGemini(body: any, model: string) {
  const candidate = body?.candidates?.[0];
  const content = Array.isArray(candidate?.content?.parts) ? candidate.content.parts.map((x: any) => x?.text || "").join("") : "";
  const usage = body?.usageMetadata || {};
  return {
    id: body?.responseId || `aurora_${crypto.randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: candidate?.finishReason || "stop" }],
    usage: { prompt_tokens: usage.promptTokenCount || 0, completion_tokens: usage.candidatesTokenCount || 0, total_tokens: usage.totalTokenCount || 0 },
  };
}

function normalizeMistral(body: any, model: string) {
  const message = body?.choices?.[0]?.message || {};
  const rawContent = message.content;
  const content = typeof rawContent === "string" ? rawContent : Array.isArray(rawContent)
    ? rawContent.map((part: any) => part?.text || part?.content || "").join("") : "";
  const usage = body?.usage || {};
  return {
    id: body?.id || `aurora_${crypto.randomUUID()}`,
    object: "chat.completion",
    created: body?.created || Math.floor(Date.now() / 1000),
    model: body?.model || model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: body?.choices?.[0]?.finish_reason || "stop" }],
    usage: { prompt_tokens: usage.prompt_tokens || 0, completion_tokens: usage.completion_tokens || 0, total_tokens: usage.total_tokens || 0 },
  };
}

function openAiChunk(content: string, finish = false) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish ? "stop" : null }] })}\n\n`;
}

async function normalizeProviderStream(response: Response, protocol: ProviderProtocol): Promise<Response> {
  if (!response.body || protocol === "openai") return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let finished = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            if (!finished) controller.enqueue(encoder.encode(openAiChunk("", true) + "data: [DONE]\n\n"));
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || "";
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === "[DONE]") continue;
            try {
              const event = JSON.parse(raw);
              let text = "";
              let end = false;
              if (protocol === "anthropic") {
                text = event?.type === "content_block_delta" && event?.delta?.type === "text_delta" ? String(event.delta.text || "") : "";
                end = event?.type === "message_stop";
              } else if (protocol === "gemini") {
                text = Array.isArray(event?.candidates?.[0]?.content?.parts) ? event.candidates[0].content.parts.map((p: any) => p?.text || "").join("") : "";
                end = Boolean(event?.candidates?.[0]?.finishReason);
              } else {
                const delta = event?.choices?.[0]?.delta?.content;
                text = typeof delta === "string" ? delta : Array.isArray(delta) ? delta.map((p: any) => p?.text || "").join("") : "";
                end = Boolean(event?.choices?.[0]?.finish_reason);
              }
              if (text || end) controller.enqueue(encoder.encode(openAiChunk(text, end)));
              if (end) finished = true;
            } catch {
              // Ignore provider keep-alives or malformed partial event fragments.
            }
          }
          if (buffer.length > 1024 * 1024) throw new Error("Provider stream event exceeded the 1 MB safety limit.");
          return;
        }
      } catch (error) {
        controller.error(error);
        try { await reader.cancel(error); } catch { /* best effort */ }
      }
    },
    async cancel(reason) { await reader.cancel(reason); },
  });
  return new Response(stream, { status: response.status, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" } });
}

export async function sendChatCompletion(
  modelId: string,
  payload: Record<string, unknown>,
  timeoutMs = 120_000,
): Promise<Response> {
  const target = resolveModel(modelId);
  if (!target) throw new Error(`Model ${modelId} is not configured in the server-side model allow-list.`);
  if (!target.apiKey && target.provider !== "local") throw new Error(`The ${target.provider} provider API key is not configured.`);
  const request = buildProviderRequest(target, payload);
  const upstream = await fetch(request.url, {
    method: "POST",
    headers: request.headers,
    body: JSON.stringify(request.body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!upstream.ok) return upstream;
  if (payload.stream === true) return await normalizeProviderStream(upstream, target.protocol);

  const raw = await upstream.json();
  if (target.protocol === "openai") return new Response(JSON.stringify(raw), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } });
  const normalized = target.protocol === "anthropic" ? normalizeAnthropic(raw, target.model) : target.protocol === "gemini" ? normalizeGemini(raw, target.model) : normalizeMistral(raw, target.model);
  return new Response(JSON.stringify(normalized), { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

async function listProviderModels(p: ProviderConfig): Promise<string[]> {
  const headers: Record<string, string> = {};
  if (p.protocol === "anthropic" && p.apiKey) {
    headers["x-api-key"] = p.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (p.protocol === "gemini" && p.apiKey) headers["x-goog-api-key"] = p.apiKey;
  else if (p.apiKey) headers.Authorization = `Bearer ${p.apiKey}`;
  const response = await fetch(`${p.baseUrl}/models`, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : [];
  return rows.map((item: any) => {
    const id = typeof item === "string" ? item : (item?.id || item?.name || "");
    return String(id).replace(/^models\//, "");
  }).filter(Boolean);
}

export async function getModelRegistry(): Promise<{ data: Array<{ id: string; provider: string; source: string }>; providers: Array<{ id: string; protocol: string; configured: boolean; reachable: boolean; models: number; error?: string }> }> {
  const providerResults = await Promise.all(providerAliases().map(async (alias) => {
    const data: Array<{ id: string; provider: string; source: string }> = [];
    const p = providerConfig(alias);
    const secure = Boolean(p.baseUrl && isSecureEndpoint(p.baseUrl, p.alias));
    if (!secure || !p.models.length || (!p.apiKey && p.alias !== "local")) {
      return {
        data,
        provider: { id: p.alias, protocol: p.protocol, configured: false, reachable: false, models: 0, error: !secure ? "Secure HTTPS endpoint is missing or invalid." : (!p.models.length ? "No model allow-list configured." : "Provider API key is missing.") },
      };
    }
    try {
      const discovered = new Set(await listProviderModels(p));
      const accepted = p.models.filter((model) => discovered.has(model));
      for (const model of accepted) data.push({ id: `${p.alias}/${model}`, provider: p.alias, source: "provider-api" });
      const unsupported = accepted.length === 0 && p.models.length > 0;
      if (unsupported) for (const model of p.models) data.push({ id: `${p.alias}/${model}`, provider: p.alias, source: "configured-allow-list" });
      return {
        data,
        provider: { id: p.alias, protocol: p.protocol, configured: true, reachable: true, models: accepted.length || p.models.length, ...(unsupported ? { error: "Provider catalogue returned no matching IDs; allow-list retained. Run a generation test to verify inference." } : {}) },
      };
    } catch (error) {
      for (const model of p.models) data.push({ id: `${p.alias}/${model}`, provider: p.alias, source: "configured-allow-list" });
      return {
        data,
        provider: { id: p.alias, protocol: p.protocol, configured: true, reachable: false, models: 0, error: error instanceof Error ? error.message : "Provider registry request failed" },
      };
    }
  }));

  const data = providerResults.flatMap((result) => result.data);
  const providers = providerResults.map((result) => result.provider);
  const legacy = legacyConfig();
  if (legacy.baseUrl && isSecureEndpoint(legacy.baseUrl, "legacy")) {
    try {
      const discovered = new Set(await listProviderModels({ alias: "legacy", ...legacy, models: [], protocol: "openai" }));
      const ids = getConfiguredModelIds().filter((id) => !id.includes("/"));
      const accepted = ids.filter((id) => discovered.has(id));
      for (const model of (accepted.length ? accepted : ids)) data.push({ id: model, provider: "legacy", source: accepted.length ? "provider-api" : "configured-allow-list" });
      providers.push({ id: "legacy", protocol: "openai", configured: true, reachable: true, models: accepted.length || ids.length, ...(accepted.length ? {} : { error: "Legacy model catalogue did not match allow-list; run a generation test." }) });
    } catch (error) {
      const ids = getConfiguredModelIds().filter((id) => !id.includes("/"));
      for (const model of ids) data.push({ id: model, provider: "legacy", source: "configured-allow-list" });
      providers.push({ id: "legacy", protocol: "openai", configured: true, reachable: false, models: 0, error: error instanceof Error ? error.message : "Legacy registry request failed" });
    }
  }
  const unique = [...new Map(data.map((item) => [item.id, item])).values()];
  return { data: unique, providers };
}
