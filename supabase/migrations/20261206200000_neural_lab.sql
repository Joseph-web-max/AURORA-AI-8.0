-- AURORA AI 7.0: secure training registry, datasets and model artifacts.
create table if not exists public.training_datasets (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
 name text not null check(length(name) between 2 and 120), storage_path text not null,
 format text not null default 'jsonl' check(format in ('jsonl','csv','text')),
 consent_attested boolean not null default false, row_count integer not null default 0 check(row_count>=0),
 created_at timestamptz not null default now()
);
create table if not exists public.training_jobs (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
 dataset_id uuid references public.training_datasets(id) on delete set null,
 job_type text not null check(job_type in ('sft','pretrain_small')),
 base_model text not null, status text not null default 'queued' check(status in ('queued','submitted','running','completed','failed','cancelled')),
 config jsonb not null default '{}'::jsonb, worker_job_id text, result jsonb, error text,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table if not exists public.model_artifacts (
 id uuid primary key default gen_random_uuid(), owner_id uuid not null references auth.users(id) on delete cascade,
 training_job_id uuid references public.training_jobs(id) on delete set null, name text not null,
 version text not null, artifact_uri text not null, base_model text, model_type text not null check(model_type in ('fine_tuned','from_scratch')),
 evaluation jsonb not null default '{}'::jsonb, approved boolean not null default false,
 created_at timestamptz not null default now(), unique(owner_id,name,version)
);
create index if not exists training_jobs_user_created_idx on public.training_jobs(user_id,created_at desc);
create index if not exists model_artifacts_owner_created_idx on public.model_artifacts(owner_id,created_at desc);
alter table public.training_datasets enable row level security;
alter table public.training_jobs enable row level security;
alter table public.model_artifacts enable row level security;
drop policy if exists training_datasets_own on public.training_datasets;
create policy training_datasets_own on public.training_datasets for all to authenticated using(auth.uid()=user_id) with check(auth.uid()=user_id);
drop policy if exists training_jobs_own on public.training_jobs;
create policy training_jobs_own on public.training_jobs for select to authenticated using(auth.uid()=user_id);
drop policy if exists model_artifacts_own on public.model_artifacts;
create policy model_artifacts_own on public.model_artifacts for select to authenticated using(auth.uid()=owner_id);
grant select,insert,delete on public.training_datasets to authenticated;
grant select on public.training_jobs,public.model_artifacts to authenticated;
grant all on public.training_datasets,public.training_jobs,public.model_artifacts to service_role;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values('aurora-training','aurora-training',false,50000000,array['application/json','application/x-ndjson','text/plain','text/csv']) on conflict(id) do nothing;
drop policy if exists aurora_training_owner_read on storage.objects;
create policy aurora_training_owner_read on storage.objects for select to authenticated using(bucket_id='aurora-training' and (storage.foldername(name))[1]=auth.uid()::text);
drop policy if exists aurora_training_owner_insert on storage.objects;
create policy aurora_training_owner_insert on storage.objects for insert to authenticated with check(bucket_id='aurora-training' and (storage.foldername(name))[1]=auth.uid()::text);
drop policy if exists aurora_training_owner_delete on storage.objects;
create policy aurora_training_owner_delete on storage.objects for delete to authenticated using(bucket_id='aurora-training' and (storage.foldername(name))[1]=auth.uid()::text);
