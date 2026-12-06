# AURORA AI 5.0 — Release notes

## Included

- Offline-first queue for chat, project and knowledge writes/deletes; queue flushes after connectivity returns.
- Password-encrypted workspace export/import (PBKDF2-SHA-256, 310,000 iterations; AES-256-GCM).
- Explicit deletion of current anonymous session's supported cloud records, model telemetry, evaluation history and rate-limit counters under row-level access rules.
- `model-evaluate` Supabase Edge Function: four fixed smoke checks against up to three allow-listed/configured models; real provider requests and owner-scoped result persistence.
- Admin Control Centre benchmark action/history and evaluation count.
- Bounded retry for read-only diagnostics, streaming chat timeout, storage persistence request, network status label, improved PWA offline shell cache.
- CI TypeScript syntax validation for Supabase Edge Function files.

## Important limits

- No live deployment or Supabase database migration was performed from this package build.
- AI, research, image, video and code provider calls require a deployed function and configured provider credentials.
- Model benchmark score is a simple answer/keyword smoke score, not an overall intelligence, factuality or safety rating.
- Offline mode supports viewing the cached application and local workspace; actual AI/model/research calls require internet.
- Anonymous sessions do not provide guaranteed account recovery or automatic cross-device identity.
