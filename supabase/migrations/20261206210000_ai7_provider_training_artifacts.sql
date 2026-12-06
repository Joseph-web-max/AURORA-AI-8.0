-- AURORA AI 7.0: provider-neutral registry diagnostics and production-safe training metadata.
-- Apply after 20261206200000_neural_lab.sql.

alter table public.training_jobs
  add column if not exists progress integer not null default 0 check (progress between 0 and 100),
  add column if not exists started_at timestamptz,
  add column if not exists completed_at timestamptz,
  add column if not exists worker_heartbeat_at timestamptz;

create index if not exists training_jobs_status_created_idx
  on public.training_jobs(status, created_at desc);

-- Model artifacts are private. The worker uploads through the service role; owners may read only
-- objects under their own UUID folder. The bucket remains private and is not world-readable.
insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('aurora-models', 'aurora-models', false, 2147483648, null)
on conflict (id) do update set public = false, file_size_limit = 2147483648, allowed_mime_types = null;

drop policy if exists aurora_models_owner_read on storage.objects;
create policy aurora_models_owner_read on storage.objects
  for select to authenticated
  using (bucket_id = 'aurora-models' and (storage.foldername(name))[1] = auth.uid()::text);

grant select on public.training_datasets, public.training_jobs, public.model_artifacts to authenticated;
grant all on public.training_jobs, public.model_artifacts to service_role;

-- Training job rows and artifact records are created/updated only by server-side Edge Functions.
revoke insert, update, delete on public.training_jobs from anon, authenticated;
revoke insert, update, delete on public.model_artifacts from anon, authenticated;

-- Prevent an authenticated browser session from directly changing storage object ownership metadata.
-- Existing per-user upload/read/delete rules for aurora-training remain in effect.
