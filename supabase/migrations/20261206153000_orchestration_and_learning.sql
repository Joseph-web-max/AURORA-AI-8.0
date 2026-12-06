-- AURORA AI 4.0: auditable model routing, evidence-led question discovery and reviewed examples.
-- Run after 20261206120000_initial_schema.sql.

alter table public.knowledge_items
  add column if not exists is_approved_for_training boolean not null default false,
  add column if not exists reviewed_at timestamptz;

create table if not exists public.model_request_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  model text not null,
  task_type text not null default 'general',
  status text not null check (status in ('success','failed')),
  latency_ms integer not null default 0 check (latency_ms >= 0),
  fallback_used boolean not null default false,
  error_code text,
  created_at timestamptz not null default now()
);
create index if not exists model_request_logs_user_created_idx on public.model_request_logs(user_id, created_at desc);
create index if not exists model_request_logs_user_model_idx on public.model_request_logs(user_id, model, created_at desc);
alter table public.model_request_logs enable row level security;
drop policy if exists "model_logs_select_own" on public.model_request_logs;
create policy "model_logs_select_own" on public.model_request_logs for select to authenticated using (auth.uid() = user_id);
grant select on public.model_request_logs to authenticated;
grant all on public.model_request_logs to service_role;
revoke insert, update, delete on public.model_request_logs from anon, authenticated;

create table if not exists public.research_questions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  discipline text not null,
  question text not null,
  rationale text not null,
  evidence_gap text not null default '',
  sources jsonb not null default '[]'::jsonb,
  status text not null default 'suggested' check (status in ('suggested','queued','researched','dismissed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists research_questions_user_created_idx on public.research_questions(user_id, created_at desc);
alter table public.research_questions enable row level security;
drop policy if exists "research_questions_select_own" on public.research_questions;
create policy "research_questions_select_own" on public.research_questions for select to authenticated using (auth.uid() = user_id);
drop policy if exists "research_questions_update_own" on public.research_questions;
create policy "research_questions_update_own" on public.research_questions for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "research_questions_delete_own" on public.research_questions;
create policy "research_questions_delete_own" on public.research_questions for delete to authenticated using (auth.uid() = user_id);
grant select, update, delete on public.research_questions to authenticated;
grant all on public.research_questions to service_role;

-- No client INSERT policy exists for telemetry or generated research-question records.
-- The server-side service role writes these rows after authenticated requests.
