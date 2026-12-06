# AURORA AI 8.0 — Audit and implementation record

## Scope and evidence

This report describes the source package in this archive. It is not evidence that the remote GitHub Pages website, the user's Supabase project, external AI provider accounts, Stripe account, email service or GPU host have been deployed or modified. The package contains implementation source, templates and local validation scripts; external accounts and secrets must be supplied by the owner.

## Preserved workspace

The 17 original navigation routes remain in `index.html` and their page renderers remain in `app.js`. Aurora Neural Lab and Organizations & Billing are additional routes, bringing the workspace to 19 navigation pages. Existing personal workspace records remain private; only content explicitly published through the organisation resources feature is shared within an organisation.

## AURORA AI 8.0 implementation

### Identity and organisations

1. Added a profile table linked to Supabase Auth users.
2. Added permanent email/password account workflows, sign-in, password recovery and anonymous-account upgrade controls in the frontend.
3. Added organisations and owner/admin/member/viewer memberships.
4. Added seven-day one-time invitations stored as SHA-256 token hashes, with verified recipient email checks. Resend delivery is optional; a secure manual invitation link is available when mail is not configured.
5. Added explicit organisation-shared notes, links and project references with row-level security. Personal chats/projects are not automatically copied into shared tenant records.
6. Restricted organisation creation, invitations and paid billing to permanent verified accounts. Membership/invitation mutations run through authenticated Edge Functions.

### Billing and Developer API

1. Added Stripe Checkout for personal Pro and organisation Team/Enterprise plans, including owner/admin validation for organisation plans.
2. Added a billing portal with organisation and personal subscription lookup.
3. Added a webhook endpoint that validates Stripe's HMAC signature and timestamp, tracks event IDs for idempotent processing and updates subscription status only from verified lifecycle events.
4. Added subscription-linked API quotas and key-count limits. API keys are hashed at rest and displayed only once.
5. Added `aurora-api` GET model catalogue and POST text chat completion, including Server-Sent Events when `stream=true`.
6. The public API is text-oriented; usage accounting records accepted streams and is not a token-metering or provider-invoice system.

### Neural Lab and training worker

1. Retained SFT/LoRA fine-tuning of server-allow-listed open-weight models and small from-scratch GPT-style research training.
2. Added persistent job payloads and work-directory metadata to the worker's SQLite database, WAL journaling and busy timeout.
3. Added owner-bound dataset object paths and worker-side signed URL refresh when a previously issued URL expires.
4. Added checkpoint continuation for Transformers training when checkpoint files persist on the mounted worker volume.
5. Added owner-requested cancellation with stop checks at safe training steps.
6. Added global and per-owner pending-job limits; resumable TUS uploads remain in place for larger datasets and model artifacts.
7. Kept model artifacts private and unapproved by default. Production use still requires independent evaluation, review and a separately hosted secured inference endpoint.

### Provider and deployment updates

1. Retained native text adapters for OpenAI-compatible endpoints, Anthropic Messages, Gemini, Mistral, and compatible DeepSeek/local endpoints.
2. Updated Deploy Centre for seven SQL migrations, native provider secrets, account/email requirements, Stripe configuration and GPU worker deployment.
3. Added explicit alternatives for missing Stripe/email services, unavailable GPU resources, unsupported provider protocol features and multi-node training scale.
4. Updated the service-worker cache version, application version and deployment/documentation files to 8.0.

## Validation performed in this package

The package validator checks required files, all 19 navigation routes against renderer cases, seven ordered migrations, key auth/org/billing/API/worker source markers, JavaScript syntax, TypeScript transpilation/type checks, Python worker syntax and focused mocked worker tests.

Passing these checks does not apply SQL to a live Supabase database, verify real provider credentials, complete a Stripe transaction, send a real invitation email, prove a GPU is available, benchmark model quality, conduct a load test or certify security/privacy compliance.

## Owner deployment and acceptance actions

1. Back up the target Supabase project and apply all seven migrations in timestamp order in a staging project first.
2. Configure Supabase Auth email provider, SMTP, verification and recovery redirects. Test permanent accounts and account recovery.
3. Deploy all Edge Functions and set the documented server secrets. Run individual text generation smoke tests for each configured provider.
4. Configure Stripe in test mode, verify Checkout and the billing portal, send test webhook lifecycle events and confirm that entitlements change only after verified webhook handling. Use an external manual invoice route if Stripe is unavailable.
5. Configure Resend/SMTP or test manual invitation-link delivery. Verify expired, reused and wrong-email invitation tokens are rejected.
6. Test organisation RLS using separate owner/admin/member/viewer accounts, including attempts to access another tenant's resources.
7. Deploy the GPU worker on a persistent disk, test signed dataset upload, short SFT and small from-scratch training, restart with an available checkpoint, refresh an expired dataset URL and cancel a running job.
8. Test the public API with a low-quota key, including model listing, ordinary responses, streaming, revocation and rate limiting.
9. Arrange an independent penetration test, vulnerability review, load test, backup restore exercise, data protection/legal review and incident response drill before a public, government, university or regulated-sector launch.

## Remaining boundaries and alternatives

- The common gateway/API unifies text chat and text streaming. Use native provider APIs or build a dedicated tested adapter for unsupported tool calls, citations, reasoning metadata and multimodal request formats.
- The worker is one host/process with a local SQLite queue, not a distributed GPU scheduler. Use Redis/Celery, Ray or a managed GPU platform for fleet scheduling and shared checkpoints.
- The from-scratch model is a small research implementation, not a frontier-scale foundation model. Fine-tune licensed open-weight models near-term; larger pretraining requires a properly funded distributed compute and data programme.
- Trained artifacts are not automatically promoted. Evaluate, manually approve and host them behind a secured inference service before registering as a live local provider.
- Organisation sharing is limited to explicitly published resources. A tenant-aware project/chat schema and tested migration are required before sharing legacy data.
- Stripe does not provide a complete global tax/invoicing/legal compliance layer in this source package. Use a qualified regional billing provider or an audited manual finance process.
- Image/video generation remains dependent on configured external providers. Add dedicated self-hosted or licensed model endpoints if provider independence is required.
- Multi-region failover, external security certification and zero-downtime guarantees are not included. Use CDN/edge hosting, managed backup/replica features, tested recovery procedures and independent assurance.
