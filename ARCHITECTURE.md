# AURORA AI 8.0 — System architecture

## 1. Product shape

AURORA AI 8.0 is a hybrid AI workspace, organisation-aware platform and model-development environment. It preserves the 17 original workspace routes and adds Aurora Neural Lab plus Organizations & Billing, for 19 navigation routes in total. Static assets can be hosted on a static web host; authenticated identity, tenant data, secrets and server-side orchestration run through Supabase; AI inference, media generation, billing, email and GPU training depend on separately configured providers/services.

The browser receives only the Supabase public URL and anon/publishable key. Provider API keys, Stripe credentials, service-role keys and worker bearer tokens remain server-side.

## 2. Runtime architecture

```text
Browser / PWA (19 routes)
  | public Supabase URL + anon key; authenticated user JWT
  +--> Supabase Auth (anonymous trial + permanent verified accounts)
  +--> Supabase Postgres + RLS
  |      |-- personal workspace records
  |      |-- profiles, organizations, memberships, invitations
  |      |-- explicitly shared organization resources
  |      |-- developer API key hashes and usage
  |      |-- billing subscription mirrors and private event ledger
  |      +-- model evaluation, training jobs and artifact metadata
  +--> Supabase private Storage
  |      |-- owner-scoped datasets
  |      +-- private model artifacts/checkpoints
  +--> Supabase Edge Functions
          |-- native text provider adapters and fallback routing
          |-- research, comparison, evaluation and Developer API (SSE text)
          |-- image/video/code/security specialist endpoints
          |-- organisation/account management
          |-- Stripe checkout/portal and signature-verified webhook
          +-- authenticated training-jobs / training-status
                     |
                     +-- private HTTPS + shared bearer token
                               |
                         Aurora GPU Training Worker
                           |-- FastAPI worker API
                           |-- persistent SQLite/WAL state on one host
                           |-- bounded single-host executor + per-owner queue limits
                           |-- owner-checked dataset path and signed URL refresh
                           |-- checkpoint-aware Transformers Trainer / PEFT
                           |-- small from-scratch GPT-style research model
                           +-- TUS resumable upload to private Supabase artifacts
```

## 3. Identity and tenant architecture

- Supabase Auth handles anonymous personal trials and permanent email/password accounts. Organisation creation, invitations and paid billing require a permanent account with verified email.
- `user_profiles` is tied to `auth.users`. The profile view exposes only the profile fields permitted by its RLS policy.
- `organizations` contains the tenant record. `organization_memberships` enforces owner/admin/member/viewer roles.
- `organization_invitations` stores a SHA-256 token hash, expires invitations after seven days and accepts a token once after checking the verified email.
- `organization_resources` stores explicitly published notes, links and project references under tenant RLS. Existing personal chats, projects and knowledge are deliberately not auto-shared; a tenant-aware data migration is needed before those record types can be shared safely.
- Mutating organisation membership and invitation state is performed through authenticated Edge Functions with service-role credentials. Owners/admins can adjust eligible roles and remove members; only owners can grant admin rights. Member removal revokes keys scoped to that organisation. Ownership transfer is intentionally not included. Browser clients receive only permitted reads and RLS-governed shared-resource CRUD.

## 4. Universal AI Gateway

### 4.1 Provider configuration

The gateway reads `AURORA_PROVIDER_IDS` and per-alias Edge Function secrets:

- `AURORA_PROVIDER_<ALIAS>_PROTOCOL`
- `AURORA_PROVIDER_<ALIAS>_BASE_URL`
- `AURORA_PROVIDER_<ALIAS>_API_KEY`
- `AURORA_PROVIDER_<ALIAS>_MODELS`

Configured model identifiers are namespaced as `alias/provider-model-id`. Only server-allow-listed IDs are eligible for the gateway. Provider secrets are not returned in browser model catalogues.

### 4.2 Included text adapters

- `openai`: OpenAI Chat Completions style API, also used for compatible endpoints such as DeepSeek and controlled local inference servers.
- `anthropic`: native Claude Messages API and text streaming normalization.
- `gemini`: native Gemini generateContent / streamGenerateContent text paths.
- `mistral`: Mistral Chat Completions text path.
- `OTHER`: extension alias for one of the supported adapter protocols; arbitrary new protocols require an implementation and tests.

The common chat and public Developer API contracts are text-oriented. Tool calling, citations, provider-specific reasoning metadata, files and image/audio/video input formats are not fully normalized. For those capabilities use a provider-native endpoint or add a dedicated adapter and contract tests. Image and video generation remain separate service integrations.

### 4.3 Resilience

- Namespaced identifiers prevent provider/model name collisions.
- Provider secrets and base URLs remain server-side. Remote endpoints must use HTTPS.
- Ordered cross-provider fallback can be configured for retryable provider errors. It does not imply that the fallback is equally capable, cheaper or available.
- Model catalogue reachability is not considered a successful generation test; use a real prompt smoke test.

## 5. Developer API

`aurora-api` validates a one-time-generated `aur_live_...` key by SHA-256 hash, verifies active organisation membership for organisation-scoped keys, checks its per-minute quota, returns configured model IDs and accepts text chat-completion requests. `stream:true` relays the upstream text SSE stream. Key creation/revocation and per-key request logging are managed through `developer-keys`.

Streaming usage is recorded when the upstream stream is accepted, not by measuring every token or confirming client receipt. Stored API quota is a ceiling, and the gateway re-checks the current personal or organisation entitlement on each request. A downgrade/expiry can reduce a key immediately; recreate it to raise its ceiling after an upgrade. This usage ledger is not a substitute for provider billing records.

## 6. Organisation billing

- Personal Pro and organisation Team/Enterprise subscriptions use Stripe Checkout.
- Team and Enterprise checkout requires an organisation owner/admin and stores the organisation ID in Stripe metadata.
- The customer portal requires owner/admin for organisation billing. If no organisation Stripe customer exists, the function can fall back to the verified user's personal customer record.
- `stripe-webhook` has JWT verification disabled only because it validates Stripe's signed webhook header itself. It enforces a timestamp tolerance, stores event IDs in `billing_events`, updates the subscription mirror from lifecycle events and does not grant access simply because a browser redirected from Checkout.
- If Stripe is not configured, manual invoice/purchase-order handling is an external business process. No statutory tax invoice, tax engine or region-specific billing integration is included.

## 7. Neural Lab / GPU worker

### 7.1 Training modes

- SFT/LoRA fine-tuning of server-allow-listed open-weight causal language models.
- A small GPT-style decoder and byte-level tokenizer trained from random initialisation as a research-scale demonstration.

### 7.2 Resilience and security

- Worker job payloads and local work directories are persisted in SQLite on a persistent disk. SQLite uses WAL and a configured busy timeout.
- Active job counts are bounded globally and per owner. The worker is deliberately one host/process in this release.
- On restart, recoverable jobs are re-queued. A saved Transformers checkpoint is used when present; the dataset can be re-signed from its verified owner-scoped private object path if its earlier signed URL expired.
- If the worker disk, dataset or checkpoint is lost or corrupt, the job fails and must be submitted again. Back up the worker volume.
- Cancellation changes job state and training callbacks stop at a safe step; a current kernel step may finish first.
- Dataset ownership is checked both in Edge Functions and in the GPU worker. The worker does not expose signed dataset URLs or internal filesystem paths through status responses.
- Large dataset and artifact transfers use Supabase Storage TUS uploads.
- Artifacts are private and unapproved by default. Manual evaluation, review and deployment into a secure inference endpoint are required before adding the endpoint to the `LOCAL` provider.

### 7.3 Scale alternative

The local SQLite queue is not a distributed queue and must not be shared by multiple containers. To scale horizontally, replace it with Redis/Celery, Ray or a managed GPU scheduler; add worker leases/heartbeats, shared artifact/checkpoint storage, tenant resource quotas and retry/idempotency controls. The small local worker is a suitable alternative for early experiments when a cluster is not available.

## 8. Security boundaries

- Supabase service-role, provider, Stripe, email and worker bearer secrets are server-side only.
- Authenticated Edge Functions validate user identity; organisation operations require role checks.
- RLS governs personal and tenant resources. Explicit shared resources are separate from private chats and projects.
- Invitations use one-time hashed tokens, verified recipient email and expiry.
- Stripe webhooks are signature verified and event-idempotent.
- API keys are hashed and shown only once; requests are rate limited.
- Training datasets and model artifacts are in private buckets with owner-scoped policies. Worker signed URLs are short-lived and checked against the configured Supabase project, bucket and owner path.
- The worker must sit behind TLS/private network controls, use a dedicated persistent volume and be patched/monitored.
- Training data and model licences require review. Do not use private or sensitive records without a lawful basis and appropriate safeguards.

## 9. Explicit product boundaries and alternatives

AURORA 8.0 is not a zero-limitation product and does not claim parity/superiority over ChatGPT, Claude or other frontier systems.

| Boundary | Alternative / next engineering step |
|---|---|
| Text-first common provider contract | Use native APIs for tool calls, citations and multimodal inputs; build/test specialized adapters. |
| Single-node SQLite training service | Move to Redis/Celery, Ray or managed GPU jobs for multi-node scheduling. |
| Small from-scratch model only | Fine-tune open-weight models now; fund a licensed data and distributed GPU pretraining programme for larger foundation models. |
| No automatic artifact promotion | Independent evaluation + approval + secured vLLM-compatible inference host + explicit model registry update. |
| Organisation sharing limited to explicit resources | Build tenant-aware projects/chats after schema migration and permission regression testing. |
| Stripe subscriptions, not usage-based/seat-count billing or full regional tax invoicing | Integrate a qualified invoicing/tax provider or use an audited manual finance process. |
| External image/video generation | Retain external provider services or integrate compatible self-hosted image/video inference. |
| No global multi-region failover | CDN/edge hosting, regional inference, managed database replicas/backups and tested recovery runbooks. |
| No independent security certification | External penetration testing, privacy/legal review, load testing, incident response and restore drills. |

These alternatives are implementation directions, not services already deployed by this ZIP.

## 10. Verification boundary

Package validators, syntax/type checks and mocked worker unit tests can detect source errors and selected regression risks. They cannot apply the migrations to the owner's live database, validate external credentials, prove GPU availability, measure model quality, certify legal compliance or replace independent security testing. Production readiness requires owner deployment and live smoke tests.
