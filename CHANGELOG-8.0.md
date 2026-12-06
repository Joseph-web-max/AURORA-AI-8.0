# AURORA AI 8.0 — Enterprise Resilience release

## Added

- Verified permanent-account workflows for sign-up, sign-in, password recovery and anonymous-account upgrade.
- Organisation records, owner/admin/member/viewer roles, email-bound one-time invitations, shared notes/links/references and tenant RLS.
- Stripe Checkout and customer portal functions for personal and organisation plans, signed webhook verification, webhook event idempotency and a subscription mirror. Team/Enterprise checkout requires an organisation owner/admin; tax, seat-based and usage-based billing still need additional configuration or a manual invoicing alternative.
- Resumable streaming text completion support in the Aurora Developer API, alongside model catalogue, one-time personal or organisation-scoped API keys, revocation and per-key quotas. Organisation keys re-check membership on each request and are revoked when their creator is removed.
- Owner-controlled training cancellation, persisted recovery payloads, dataset URL refresh, saved-checkpoint continuation, TUS artifact uploads, SQLite WAL and per-owner pending-job limits. Queue restarts can resume from available checkpoints on the configured persistent volume; this is not multi-node distributed training.
- Deploy Centre updates describing seven migrations, provider credentials, identity/billing configuration and worker deployment.
- Explicit limitations/alternative paths for distributed GPU scheduling, unsupported provider-specific modalities, global scale, billing/tax, security audit and model promotion.

## Preserved

- All 17 original workspace navigation routes.
- Aurora Neural Lab and its provider/model infrastructure from 7.0.
- Existing chat, projects, agents, coding, design, video, research, data science, robotics, security, FinTech/GIS, programming, AURORA Core, Foundry, Developer API, Admin and Deploy workflows.
- Existing media, research, code execution, MQTT and data-service integration paths.

## Important boundaries

- This is a source package, not a deployment to the user's GitHub, Supabase, Stripe, email or GPU accounts.
- Common provider and public API contracts remain text-oriented; not all provider-specific tools/citations/reasoning or image/audio/video input formats are normalized.
- GPU training is one host/process with persistent SQLite and checkpoint recovery, not a distributed multi-node fleet.
- The from-scratch model is small research-scale; trained artifacts still require evaluation, human approval and separate inference hosting.
- Existing personal chats/projects remain private and are not automatically copied into organizations.
- Stripe is an optional subscription integration; tax-compliant invoicing, region-specific billing and legal compliance are outside this release.
- No claim of frontier-model parity, zero limitations, live connectivity or professional security certification is made.
