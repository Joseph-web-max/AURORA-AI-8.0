# AURORA AI 8.0 — Enterprise Resilience, Universal Gateway and Neural Lab

AURORA AI 8.0 is a hybrid AI workspace and model-development platform. This release preserves the existing workspace, adds organisation identity and billing capabilities, strengthens the Developer API, and improves the separate GPU training worker with owner-scoped recovery, checkpoint continuation, job cancellation and resumable artifact uploads.

> **Deployment status:** This archive contains source code, migrations, configuration templates, CI checks and deployment instructions. It is not connected to your Supabase project, provider accounts, Stripe account, email service, GitHub repository or GPU host. A source integration becomes live only after the owner configures credentials, deploys it and completes a real smoke test. No production integration is represented as already connected.

## 1. What is included in 8.0

| Area | Included in the source package | Boundary / alternative |
|---|---|---|
| Universal AI Gateway | Server-side native text adapters for OpenAI-compatible APIs, Anthropic Messages, Gemini, Mistral, DeepSeek and secured local inference; namespaced model IDs; allow-lists; fallbacks; text streaming | Text chat and text streams are normalized. Advanced provider tool calls, citations, thinking metadata, structured outputs and multimodal inputs are not fully normalized. Use the provider-native API or add a dedicated adapter when those features are required. |
| Accounts | Supabase email/password sign-up, sign-in, recovery and verified-account upgrade path | Email confirmation and recovery depend on the owner's Supabase Auth email-provider and SMTP configuration. Use a configured SMTP/email service; do not disable verification for a public commercial deployment. |
| Organisations | Organisations, owner/admin/member/viewer roles, one-time expiring invitations, shared notes/links/references, organisation membership checks and row-level security | Existing personal chats, projects and private knowledge are not silently shared. Users must explicitly publish or copy material into organisation resources. Owners/admins can change eligible member roles or remove members; only the owner can grant admin rights. Owner transfer is not provided and requires a separately audited transfer flow. |
| Billing | Stripe subscription Checkout, customer portal, signed webhook verification, idempotent event log and subscription entitlement mirror | Stripe account, price IDs, webhook secret, tax setup and policy settings are owner responsibilities. Manual invoice/sales agreement is an external alternative; the app does not issue statutory invoices or automatically grant access on a browser redirect. |
| Developer API | Hashed API keys, one-time display, revocation, rate quotas, model catalogue and text-completion streaming | Usage is recorded when an upstream stream is accepted, not after every streamed token or confirmed client receipt. The public API currently accepts text message content, not every provider-specific multimodal/tool schema. |
| Neural Lab | SFT/LoRA, small from-scratch transformer research training, rights attestation, owner-bound private datasets, job cancellation, SQLite persistence, signed URL refresh, safe checkpoint continuation and TUS uploads | One GPU host / one process with local SQLite queue. This is not distributed multi-node pretraining. For scale, replace the queue with Redis/Celery, Ray or a managed GPU scheduler and use a shared durable artifact store. |
| Model governance | Private model artifacts, training metrics, dataset hash, evaluation workflow and approval state | Artifacts are not automatically promoted to live chat. Evaluate, review, host behind a secured HTTPS inference endpoint and explicitly register the endpoint as a local model. |
| Media / other tools | Existing separate image generation, video generation, research, code-run, MQTT and public-data service paths retained | These remain provider-dependent. Image/video generation uses configured external services. Code execution must not receive secrets or production credentials. MQTT requires an owner-controlled broker and ACLs. |
| Security | Server-side provider and service-role secrets, RLS, owner checks, rate limits, HTTPS endpoint enforcement, signed dataset URLs, organisation permissions and private model artifacts | Local source checks are not a professional penetration test, compliance certification, production load test or live backup/restore exercise. Arrange independent assessment before public or regulated workloads. |

## 2. Preserved workspace pages

The 17 original navigation pages are preserved, with Aurora Neural Lab and Organizations & Billing added. The 19 routes are:

1. Chat
2. Projects
3. AI Agent Team
4. Coding Studio
5. Design Studio
6. Video Studio
7. Research Lab
8. Data Science & ML
9. Robotics & IoT
10. Cybersecurity Lab
11. FinTech & GIS
12. Programming Fields
13. AURORA Core
14. AI Model Foundry
15. Developer API
16. Admin Control Centre
17. Deploy Centre
18. Aurora Neural Lab
19. Organizations & Billing

A page route is not by itself proof that every external service for that page is connected. See the integration table above and the Deploy Centre after deployment.

## 3. Provider gateway setup

### Supported provider protocols

| Alias | Protocol | Typical base URL |
|---|---|---|
| `OPENAI` | `openai` | `https://api.openai.com/v1` |
| `ANTHROPIC` | `anthropic` | `https://api.anthropic.com/v1` |
| `GEMINI` | `gemini` | `https://generativelanguage.googleapis.com/v1beta` |
| `DEEPSEEK` | `openai` compatible | `https://api.deepseek.com` |
| `MISTRAL` | `mistral` | `https://api.mistral.ai/v1` |
| `LOCAL` | `openai` compatible | Your secured vLLM / compatible server |
| `OTHER` | `openai`, `anthropic`, `gemini` or `mistral` | A provider endpoint matching one supported protocol |

The `OTHER` alias is an extension slot, not a universal translator for arbitrary APIs. A provider with a different wire protocol needs a code adapter and tests. Every remote provider needs its own server-side credentials. A keyless local endpoint is permitted only when deliberately configured and protected by private networking or other access controls.

Set the following Edge Function secrets for each configured alias:

- `AURORA_PROVIDER_<ALIAS>_PROTOCOL`
- `AURORA_PROVIDER_<ALIAS>_BASE_URL`
- `AURORA_PROVIDER_<ALIAS>_API_KEY`
- `AURORA_PROVIDER_<ALIAS>_MODELS`

Model IDs are namespaced, for example `anthropic/<exact-model-id>` or `gemini/<exact-model-id>`. The exact model IDs depend on the provider account and availability; do not use the placeholders as real models. Review `supabase/.env.example` and set only aliases for which you have valid accounts/endpoints.

Provider URLs must use HTTPS. The optional `AURORA_ALLOW_INSECURE_LOCAL=true` setting is for loopback development only and must not be enabled on public infrastructure. A remote Supabase Edge Function cannot access a developer's own computer through `localhost`; local models need a secured reachable endpoint or a private network connection.

## 4. Supabase and frontend deployment

1. Extract the ZIP and upload the **contents** of `AURORA-AI-v2` to the root of your frontend repository.
2. Configure the Supabase project URL and public anon/publishable key in AURORA Settings. Those are the only Supabase values that belong in browser configuration.
3. Configure Supabase Auth email/password provider, email confirmation, redirect URLs and an SMTP/email delivery service. Anonymous sessions may be retained for personal trials, but organisations and paid billing require a permanent verified account.
4. In Supabase SQL Editor, run all **seven migrations in timestamp order**:
   1. `20261206120000_initial_schema.sql`
   2. `20261206153000_orchestration_and_learning.sql`
   3. `20261206180000_reliability_evaluations.sql`
   4. `20261206190000_developer_api.sql`
   5. `20261206200000_neural_lab.sql`
   6. `20261206210000_ai7_provider_training_artifacts.sql`
   7. `20261206230000_aurora8_identity_organizations_billing.sql`
5. Configure server-side Edge Function secrets using `supabase/.env.example`. Never commit `.env` files or service-role/provider keys.
6. Deploy every function under `supabase/functions/`, including `organization-management`, `billing`, `stripe-webhook`, `developer-keys` and `aurora-api`.
7. Publish the frontend and `.github/workflows/` folder. The GitHub workflow can deploy Edge Functions when configured with the repository secrets `SUPABASE_ACCESS_TOKEN` and `SUPABASE_PROJECT_ID`; it does not run SQL migrations or provision the GPU worker.
8. Verify Auth, RLS, organisation membership, invitations and shared-resource isolation using two separate test accounts before inviting real users.

### Edge Function secrets

The full placeholder template is `supabase/.env.example`. Key groups include:

- Supabase: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`.
- Providers: `AURORA_PROVIDER_IDS` and per-provider `PROTOCOL`, `BASE_URL`, `API_KEY`, `MODELS`.
- Research/media: `TAVILY_API_KEY`, `OPENAI_API_KEY`, `AURORA_IMAGE_MODEL`, `REPLICATE_API_TOKEN`, `REPLICATE_MODEL_VERSION`.
- Worker: `AURORA_TRAINER_BASE_URL`, `AURORA_TRAINER_API_KEY`, `AURORA_TRAINING_BASE_MODELS`.
- Application identity and invitations: `AURORA_APP_BASE_URL`, optional `RESEND_API_KEY`, `RESEND_FROM`.
- Stripe: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO_MONTHLY`, `STRIPE_PRICE_TEAM_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_MONTHLY`.

Use a valid HTTPS `AURORA_APP_BASE_URL`. Configure the Stripe webhook endpoint at `/functions/v1/stripe-webhook` and subscribe to `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed` and `invoice.payment_succeeded`. The endpoint verifies Stripe signatures, rejects old timestamps and records event IDs for idempotency. A Checkout redirect alone does not activate a paid entitlement.

If Stripe is not available, use an external manual invoice / purchase-order process. Confirm payment through your finance process and only then update subscription entitlements using a restricted, audited server-side admin process. This package does not generate tax-compliant invoices or calculate taxes for every jurisdiction.

For invitations, configure Resend and a verified sender. Without mail credentials, the system returns a one-time invitation link for the organisation administrator to share manually; the token expires and is single use.

## 5. Aurora Developer API

Create API keys in the Developer API page. The raw key is displayed once; the database stores only its SHA-256 hash. Revoke a key immediately if it is lost or exposed. Current REST endpoint:

`POST https://YOUR_PROJECT.supabase.co/functions/v1/aurora-api`

Headers:

```http
Authorization: Bearer aur_live_YOUR_KEY
Content-Type: application/json
```

Text completion example:

```json
{
  "model": "openai/YOUR_EXACT_MODEL_ID",
  "messages": [{"role":"user","content":"Explain compound interest."}],
  "stream": false,
  "temperature": 0.4,
  "max_tokens": 1200
}
```

For streaming set `"stream": true` and consume the Server-Sent Events response. To list configured models, call `GET /functions/v1/aurora-api?action=models` with the same bearer key. Use only text messages with `system`, `user` or `assistant` roles in this API version; image, audio/video, arbitrary tool schemas and provider-specific metadata are not accepted by this unified public route. Dedicated image and video service endpoints remain separate.

API keys can be scoped to a personal account or an organisation. Organisation-scoped keys are checked against the creator’s current membership on each request; removing a member also revokes their organisation-scoped keys. The stored per-minute quota on a key is a ceiling. The API checks the current personal or organisation subscription entitlement on each request, so downgrades or expiry reduce the effective limit; after an upgrade, revoke and recreate the key if you need a higher stored ceiling. Streaming usage records one accepted upstream request, not tokens billed or confirmed bytes received by the client. Use the upstream provider's own usage records for financial reconciliation.

## 6. GPU training and model lifecycle

The independent worker is under `training-worker/`. It is not hosted by GitHub Pages or run inside Supabase Edge Functions.

### What the worker can train

- **SFT / LoRA:** fine-tune a server-allow-listed open-weight base model using a rights-cleared JSONL/JSON dataset.
- **Small from-scratch research model:** initialise and train a small GPT-2-style decoder and byte-level tokenizer from an uploaded corpus. This demonstrates actual model-weight training, but it is not a competitive foundation model.

Training jobs have bounded steps, dataset size, queue depth and per-owner active-job limits. They write checkpoints to the worker's persistent disk. On restart, queued/running jobs with saved recovery payloads are re-queued and training resumes from an available checkpoint; if the dataset/checkpoint files or persistent volume are missing/corrupt, the job fails with an error and must be resubmitted. Jobs can be cancelled by their authenticated owner and stop at the next safe training step.

Dataset files and model artifacts use Supabase Storage resumable TUS transfers. The Supabase project-wide upload limit can override a bucket setting. The worker still has a default 50 MB dataset cap and bounded training parameters; raise limits only after reviewing GPU capacity, storage cost, tenant quotas and abuse controls.

### Deploy one worker host

Requirements: Linux, Docker, compatible NVIDIA driver and NVIDIA Container Toolkit, persistent disk, Supabase service-role key for private artifact upload, and a public HTTPS or private-network route protected by the worker bearer secret.

```bash
cd training-worker
cp .env.example .env
openssl rand -hex 32  # store this as AURORA_TRAINER_API_KEY in both worker and Supabase secrets
# Fill .env on the GPU host. Never commit it.
docker build -t aurora-training-worker:8.0 .
docker volume create aurora-training-data
docker run -d --name aurora-training-worker \
  --gpus all --restart unless-stopped --env-file .env \
  -p 127.0.0.1:8080:8080 -v aurora-training-data:/srv/aurora/data \
  aurora-training-worker:8.0
```

Place a TLS reverse proxy/private service route in front of port 8080. Do not expose the worker directly over public plain HTTP. Set matching `AURORA_TRAINER_BASE_URL` and `AURORA_TRAINER_API_KEY` in Supabase Edge Function secrets. Use a dedicated worker-only service-role key where possible, and protect/backup the worker's persistent volume.

**Scale alternative:** this package supports one host and a local SQLite queue, not a distributed multi-node GPU cluster. For multi-node capacity, replace the local queue with Redis/Celery, Ray or a managed GPU job scheduler; implement worker leases/heartbeats, tenant concurrency quotas, shared checkpoints and a shared artifact store. If GPU infrastructure is unavailable, the alternative is to use a managed fine-tuning provider or deploy a small quantized open-weight model on a controlled local/inference host. CPU-only training is suitable only for tiny experiments and will be slow.

### Model promotion

Completed artifacts are private and start unapproved. The owner must inspect training/evaluation metrics, run task-specific and safety evaluations, review the data licence and model licence, then load the model/adapters into a secured inference server such as an appropriately configured vLLM-compatible endpoint. Register that endpoint as `LOCAL` only after testing and monitoring. A trained artifact is not automatically deployed into public chat.

## 7. Remaining limitations and practical alternatives

No software release can guarantee zero limitations. The known boundaries in this release are explicit:

| Remaining boundary | Practical solution / alternative |
|---|---|
| Unified Gateway covers text chat/text streaming, not all native features for every provider | Use the provider's native API for features not normalized yet, or implement and test a dedicated adapter before enabling the capability in the UI. |
| `OTHER` supports a finite set of known protocols, not any arbitrary API | Add a provider-specific adapter with request/response, streaming, auth, timeout, error and contract tests. Until then, integrate through a compatible gateway such as a secured OpenAI-compatible endpoint. |
| Training worker is one host/process and local SQLite, not distributed GPU scheduling | Add a durable queue (Redis/Celery, Ray or managed GPU jobs), worker leases, multi-node execution, shared storage and per-tenant resource quotas. |
| Small from-scratch model is not a frontier foundation model | Treat it as research. A larger model requires a funded GPU cluster, a licensed large-scale corpus, tokenizer/data pipelines, distributed training, safety teams and long-running evaluation. Fine-tune open-weight models as the near-term alternative. |
| Trained models are not auto-promoted to inference | Evaluate and approve them, host through vLLM/another secure inference server, then register as a LOCAL endpoint. Keep human approval before production traffic. |
| Organisation sharing covers explicitly published notes/links/references, not legacy personal chats/projects; ownership transfer is not included | Publish needed records as organisation resources or build a separate tenant-aware project/chat data model with migration, ownership and access tests before sharing those records. |
| Stripe billing requires a merchant account and configured prices/webhooks; tax and jurisdiction-specific invoices are not built in | Add Stripe subscription quantity/seat synchronization or a qualified local billing/invoicing provider after legal/accounting review; otherwise use an external manual invoice and audited entitlement process. |
| Email delivery depends on verified SMTP/Resend configuration | Use Supabase SMTP or another transactional email provider; if unavailable, administrators can securely share expiring invitation links. |
| Image/video generation depends on external image/video providers | Keep the existing provider integrations or connect self-hosted image/video inference services (for example a secured ComfyUI/image endpoint); create a separate adapter for video models. Aurora does not claim its own image/video foundation models. |
| No multi-region database failover or full global traffic manager is included | Use a CDN/edge frontend, managed database backups/read replicas where supported, tested restore runbooks, regional inference endpoints and a global load balancer. Validate consistency and data-residency requirements first. |
| No professional security audit or penetration test has been completed | Run an independent security assessment, dependency review, threat model, tenant-isolation tests, WAF/rate-limit review, backup restore test and incident-response drill before launch. |
| Provider/GPU/email/payment credentials are not included | Obtain accounts, place secrets in the correct server-side configuration and run controlled smoke tests. A local/mock test is not proof of a live integration. |

## 8. Security and operational release checklist

- Use HTTPS everywhere; keep provider keys, Stripe secrets, SMTP credentials, service-role keys and worker bearer tokens out of the browser and repository.
- Configure Supabase Auth email verification, redirect allow-lists, SMTP, password policy and recovery flow.
- Test organisation isolation with different roles and separate accounts. Confirm members cannot access another organisation's records.
- Apply all RLS migrations in a staging project before production. Back up the database before applying migrations.
- Enable Stripe webhook signature verification and test the full subscription lifecycle with Stripe test mode before live mode.
- Configure API quotas and provider spending/rate limits. Reconcile provider billing from provider dashboards rather than assuming Aurora's request counter is a token meter.
- Isolate the GPU worker, patch its base image/dependencies, restrict inbound networks, persist and back up checkpoints, and monitor GPU memory/disk/queue use.
- Use rights-cleared training data and verify model and dataset licences. Do not upload confidential or sensitive data without a lawful basis and appropriate safeguards.
- Run an external penetration test, vulnerability/dependency review, load test, restore exercise and legal/privacy review before serving government, university or regulated workloads.

## 9. Validation

Run from the extracted `AURORA-AI-v2` directory:

```bash
node --check app.js
node scripts/validate_typescript.cjs
node scripts/validate_typescript_types.cjs
python -m py_compile training-worker/app.py
python scripts/test_training_worker.py
python scripts/validate_package.py
```

These checks validate source syntax/type consistency, structural routes/migrations, worker syntax and focused mocked worker security/upload behavior. They do **not** apply migrations to your Supabase database, prove provider credentials work, run a paid provider request, prove GPU availability, measure model quality, certify compliance or complete a penetration test. Complete real live smoke tests after deployment.

## 10. Useful references

- OpenAI API: https://platform.openai.com/docs/api-reference
- Anthropic Messages API: https://docs.anthropic.com/en/api/messages
- Gemini API: https://ai.google.dev/api
- DeepSeek API: https://api-docs.deepseek.com/
- Mistral API: https://docs.mistral.ai/api/
- Hugging Face Transformers: https://huggingface.co/docs/transformers
- Hugging Face PEFT / LoRA: https://huggingface.co/docs/peft
- Supabase Storage resumable uploads: https://supabase.com/docs/guides/storage/uploads/resumable-uploads
- Stripe webhooks: https://docs.stripe.com/webhooks
- Resend API: https://resend.com/docs/api-reference/introduction
- vLLM serving: https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html
