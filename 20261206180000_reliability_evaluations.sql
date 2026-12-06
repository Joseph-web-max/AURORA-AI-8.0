-- AURORA AI 5.0: persist transparent model smoke-benchmark results.
-- Run after 20261206153000_orchestration_and_learning.sql.

create table if not exists public.model_evaluations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  model text not null,
  total_tests integer not null check (total_tests between 1 and 20),
  passed_tests integer not null check (passed_tests between 0 and total_tests),
  score numeric(5,2) not null check (score >= 0 and score <= 100),
  duration_ms integer not null default 0 check (duration_ms >= 0),
  details jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists model_evaluations_user_created_idx
  on public.model_evaluations(user_id, created_at desc);
alter table public.model_evaluations enable row level security;
drop policy if exists "model_evaluations_select_own" on public.model_evaluations;
create policy "model_evaluations_select_own" on public.model_evaluations
  for select to authenticated using (auth.uid() = user_id);
drop policy if exists "model_evaluations_delete_own" on public.model_evaluations;
create policy "model_evaluations_delete_own" on public.model_evaluations
  for delete to authenticated using (auth.uid() = user_id);
grant select, delete on public.model_evaluations to authenticated;
grant all on public.model_evaluations to service_role;
revoke insert, update on public.model_evaluations from anon, authenticated;
revoke delete on public.model_evaluations from anon;


-- Permit a user to erase only their own telemetry and rate-limit history.
drop policy if exists "model_logs_delete_own" on public.model_request_logs;
create policy "model_logs_delete_own" on public.model_request_logs
  for delete to authenticated using (auth.uid() = user_id);
grant delete on public.model_request_logs to authenticated;
revoke delete on public.model_request_logs from anon;

drop policy if exists "api_rate_limits_delete_own" on public.api_rate_limits;
create policy "api_rate_limits_delete_own" on public.api_rate_limits
  for delete to authenticated using (auth.uid() = user_id);
grant delete on public.api_rate_limits to authenticated;
revoke delete on public.api_rate_limits from anon;
