-- AURORA AI 3.0 — Supabase schema
-- Run in Supabase SQL Editor. Anonymous users receive a private auth.uid() and are protected by RLS.

create extension if not exists pgcrypto;

create table if not exists public.chat_threads (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'New conversation',
  messages jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists chat_threads_user_updated_idx on public.chat_threads(user_id, updated_at desc);

create table if not exists public.knowledge_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  content text not null,
  tags text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists knowledge_items_user_created_idx on public.knowledge_items(user_id, created_at desc);

create table if not exists public.research_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  topic text not null,
  status text not null default 'queued' check (status in ('queued','running','completed','failed','paused')),
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.research_findings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  topic text not null,
  content text not null,
  sources jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists research_findings_user_created_idx on public.research_findings(user_id, created_at desc);

-- Service-role-only records produced by the scheduled autonomous research job.
create table if not exists public.autonomous_runs (
  id uuid primary key default gen_random_uuid(),
  topic text not null,
  result text not null,
  sources jsonb not null default '[]'::jsonb,
  model text,
  status text not null default 'completed',
  created_at timestamptz not null default now()
);

alter table public.chat_threads enable row level security;
alter table public.knowledge_items enable row level security;
alter table public.research_tasks enable row level security;
alter table public.research_findings enable row level security;
alter table public.autonomous_runs enable row level security;

-- The anonymous Auth user is still an authenticated user. It can access only its own rows.
drop policy if exists "chat_threads_select_own" on public.chat_threads;
create policy "chat_threads_select_own" on public.chat_threads for select to authenticated using (auth.uid() = user_id);
drop policy if exists "chat_threads_insert_own" on public.chat_threads;
create policy "chat_threads_insert_own" on public.chat_threads for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "chat_threads_update_own" on public.chat_threads;
create policy "chat_threads_update_own" on public.chat_threads for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "chat_threads_delete_own" on public.chat_threads;
create policy "chat_threads_delete_own" on public.chat_threads for delete to authenticated using (auth.uid() = user_id);

drop policy if exists "knowledge_select_own" on public.knowledge_items;
create policy "knowledge_select_own" on public.knowledge_items for select to authenticated using (auth.uid() = user_id);
drop policy if exists "knowledge_insert_own" on public.knowledge_items;
create policy "knowledge_insert_own" on public.knowledge_items for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "knowledge_update_own" on public.knowledge_items;
create policy "knowledge_update_own" on public.knowledge_items for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "knowledge_delete_own" on public.knowledge_items;
create policy "knowledge_delete_own" on public.knowledge_items for delete to authenticated using (auth.uid() = user_id);

drop policy if exists "research_tasks_select_own" on public.research_tasks;
create policy "research_tasks_select_own" on public.research_tasks for select to authenticated using (auth.uid() = user_id);
drop policy if exists "research_tasks_insert_own" on public.research_tasks;
create policy "research_tasks_insert_own" on public.research_tasks for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "research_tasks_update_own" on public.research_tasks;
create policy "research_tasks_update_own" on public.research_tasks for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "research_tasks_delete_own" on public.research_tasks;
create policy "research_tasks_delete_own" on public.research_tasks for delete to authenticated using (auth.uid() = user_id);

drop policy if exists "research_findings_select_own" on public.research_findings;
create policy "research_findings_select_own" on public.research_findings for select to authenticated using (auth.uid() = user_id);
drop policy if exists "research_findings_insert_own" on public.research_findings;
create policy "research_findings_insert_own" on public.research_findings for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "research_findings_delete_own" on public.research_findings;
create policy "research_findings_delete_own" on public.research_findings for delete to authenticated using (auth.uid() = user_id);

-- No public policies are added to autonomous_runs. Edge Functions use the service role key.
grant select, insert, update, delete on public.chat_threads to authenticated;
grant select, insert, update, delete on public.knowledge_items to authenticated;
grant select, insert, update, delete on public.research_tasks to authenticated;
grant select, insert, delete on public.research_findings to authenticated;

-- Private upload bucket for future document and project assets.
insert into storage.buckets (id, name, public)
values ('aurora-files', 'aurora-files', false)
on conflict (id) do nothing;
drop policy if exists "aurora_files_read_own" on storage.objects;
create policy "aurora_files_read_own" on storage.objects for select to authenticated using (bucket_id = 'aurora-files' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "aurora_files_insert_own" on storage.objects;
create policy "aurora_files_insert_own" on storage.objects for insert to authenticated with check (bucket_id = 'aurora-files' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "aurora_files_delete_own" on storage.objects;
create policy "aurora_files_delete_own" on storage.objects for delete to authenticated using (bucket_id = 'aurora-files' and (storage.foldername(name))[1] = auth.uid()::text);

-- Per-anonymous-session API usage limits protect public provider keys from unbounded calls.
create table if not exists public.api_rate_limits (
  user_id uuid not null references auth.users(id) on delete cascade,
  bucket text not null,
  window_start timestamptz not null,
  call_count integer not null default 0,
  primary key (user_id, bucket)
);
alter table public.api_rate_limits enable row level security;

create or replace function public.aurora_consume_rate_limit(p_bucket text, p_limit integer)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_window timestamptz := date_trunc('minute', now());
  v_count integer;
begin
  if v_user is null or p_bucket is null or length(p_bucket) > 80 or p_limit < 1 or p_limit > 1000 then
    return false;
  end if;
  insert into public.api_rate_limits(user_id, bucket, window_start, call_count)
  values (v_user, p_bucket, v_window, 1)
  on conflict (user_id, bucket) do update
    set window_start = excluded.window_start,
        call_count = case
          when public.api_rate_limits.window_start < excluded.window_start then 1
          else public.api_rate_limits.call_count + 1
        end
  returning call_count into v_count;
  return v_count <= p_limit;
end;
$$;
revoke all on function public.aurora_consume_rate_limit(text, integer) from public, anon;
grant execute on function public.aurora_consume_rate_limit(text, integer) to authenticated;

-- Private projects can be shared between devices under the same anonymous session.
create table if not exists public.projects (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  description text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists projects_user_updated_idx on public.projects(user_id, updated_at desc);
alter table public.projects enable row level security;
drop policy if exists "projects_select_own" on public.projects;
create policy "projects_select_own" on public.projects for select to authenticated using (auth.uid() = user_id);
drop policy if exists "projects_insert_own" on public.projects;
create policy "projects_insert_own" on public.projects for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "projects_update_own" on public.projects;
create policy "projects_update_own" on public.projects for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "projects_delete_own" on public.projects;
create policy "projects_delete_own" on public.projects for delete to authenticated using (auth.uid() = user_id);
grant select, insert, update, delete on public.projects to authenticated;
