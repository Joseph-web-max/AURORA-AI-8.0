-- AURORA AI 6.0: user-owned developer API keys and usage controls.
-- Apply after 20261206180000_reliability_evaluations.sql.

create table if not exists public.developer_api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  key_prefix text not null unique,
  key_hash text not null unique,
  requests_per_minute integer not null default 30 check (requests_per_minute between 1 and 300),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists developer_api_keys_user_created_idx on public.developer_api_keys(user_id, created_at desc);
create index if not exists developer_api_keys_hash_idx on public.developer_api_keys(key_hash) where revoked_at is null;

create table if not exists public.developer_api_usage (
  id bigserial primary key,
  key_id uuid not null references public.developer_api_keys(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  model text not null,
  status text not null check (status in ('success','failed')),
  latency_ms integer not null default 0 check (latency_ms >= 0),
  created_at timestamptz not null default now()
);
create index if not exists developer_api_usage_key_created_idx on public.developer_api_usage(key_id, created_at desc);
create index if not exists developer_api_usage_user_created_idx on public.developer_api_usage(user_id, created_at desc);

create table if not exists public.developer_api_rate_limits (
  key_id uuid not null references public.developer_api_keys(id) on delete cascade,
  window_start timestamptz not null,
  request_count integer not null default 0,
  primary key (key_id, window_start)
);

alter table public.developer_api_keys enable row level security;
alter table public.developer_api_usage enable row level security;
alter table public.developer_api_rate_limits enable row level security;
-- No direct browser policies. Key issuance, hashing, listing, revocation and quota updates happen server-side.
revoke all on public.developer_api_keys from anon, authenticated;
revoke all on public.developer_api_usage from anon, authenticated;
revoke all on public.developer_api_rate_limits from anon, authenticated;
grant all on public.developer_api_keys to service_role;
grant all on public.developer_api_usage to service_role;
grant all on public.developer_api_rate_limits to service_role;
grant usage, select on sequence public.developer_api_usage_id_seq to service_role;

create or replace function public.aurora_consume_developer_api_limit(p_key_id uuid, p_limit integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
  v_revoked_at timestamptz;
  v_window timestamptz := date_trunc('minute', now());
begin
  -- Serialize quota admission with key revocation so revoked keys cannot start new requests.
  select revoked_at into v_revoked_at
  from public.developer_api_keys
  where id = p_key_id
  for update;
  if not found or v_revoked_at is not null then
    return false;
  end if;

  insert into public.developer_api_rate_limits(key_id, window_start, request_count)
  values (p_key_id, v_window, 1)
  on conflict (key_id, window_start)
  do update set request_count = public.developer_api_rate_limits.request_count + 1
  returning request_count into v_count;
  return v_count <= greatest(1, least(coalesce(p_limit, 30), 300));
end;
$$;
revoke all on function public.aurora_consume_developer_api_limit(uuid, integer) from public, anon, authenticated;
grant execute on function public.aurora_consume_developer_api_limit(uuid, integer) to service_role;
