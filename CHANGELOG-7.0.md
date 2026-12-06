# AURORA AI 7.0 — Hybrid Neural Intelligence

## Added
- Native Anthropic Messages and Google Gemini generateContent adapters.
- Namespaced model routing for OpenAI, Anthropic, Gemini, DeepSeek, Mistral, local and future provider aliases.
- Normalized text responses for the existing chat and comparison interfaces.
- Aurora Neural Lab page for private dataset upload, consent attestation, GPU job submission and status tracking.
- Training database migration with owner-scoped RLS, private storage and model artifact registry.
- Resumable TUS uploads for larger training datasets and model artifacts.
- Independent worker-side owner-folder validation for signed dataset URLs and restart handling for interrupted in-process jobs.
- Secured training orchestration Edge Functions.
- Containerized reference GPU worker supporting supervised fine-tuning and small experimental from-scratch causal LM training.
- Provider and trainer configuration examples; deployment documentation.

## Important boundaries
- Provider credentials remain server-side; users cannot submit arbitrary model endpoints or base model identifiers.
- Training is disabled until a private GPU worker is deployed and configured.
- From-scratch mode is a small research model, not a competitive frontier foundation model.
- Trained artifacts are not automatically promoted to production chat; evaluation and operator approval are required.
- Provider-specific multimodal inputs, tool calls and advanced metadata need further adapters before claiming feature parity across vendors.
