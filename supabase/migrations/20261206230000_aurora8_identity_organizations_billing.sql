-- AURORA AI 8.0: permanent identity, organisation memberships and subscription ledger.
-- Existing user-owned workspace tables remain compatible; organisation membership is an
-- access-control layer for teams, not a claim that every legacy row is automatically shared.

create table if not exists public.user_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text,
  display_name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.aurora_sync_profile()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  insert into public.user_profiles(user_id,email,display_name,updated_at)
  values(new.id,new.email,coalesce(new.raw_user_meta_data->>'display_name',''),now())
  on conflict(user_id) do update set email=excluded.email,
    display_name=case when excluded.display_name<>'' then excluded.display_name else user_profiles.display_name end,
    updated_at=now();
  return new;
end;
$$;
drop trigger if exists aurora_auth_profile_sync on auth.users;
create trigger aurora_auth_profile_sync after insert or update of email,raw_user_meta_data on auth.users
for each row execute function public.aurora_sync_profile();

insert into public.user_profiles(user_id,email,display_name)
select id,email,coalesce(raw_user_meta_data->>'display_name','') from auth.users
on conflict(user_id) do update set email=excluded.email;

create table if not exists public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null check(length(name) between 2 and 120),
  slug text not null unique check(length(slug) between 3 and 80),
  owner_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.organization_memberships (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.user_profiles(user_id) on delete cascade,
  role text not null default 'member' check(role in ('owner','admin','member','viewer')),
  joined_at timestamptz not null default now(),
  unique(organization_id,user_id)
);
create index if not exists organization_memberships_user_idx on public.organization_memberships(user_id,joined_at desc);
create index if not exists organization_memberships_org_idx on public.organization_memberships(organization_id,role);

create table if not exists public.organization_invitations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  email text not null,
  role text not null default 'member' check(role in ('admin','member','viewer')),
  token_hash text not null unique,
  invited_by uuid not null references auth.users(id) on delete restrict,
  expires_at timestamptz not null default (now() + interval '7 days'),
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists organization_invitations_org_idx on public.organization_invitations(organization_id,created_at desc);

-- Tenant-scoped shared notes, links and project references. Legacy personal chats/projects
-- are not silently copied into an organisation; users explicitly publish resources here.
create table if not exists public.organization_resources (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete restrict,
  resource_type text not null default 'note' check(resource_type in ('note','link','reference')),
  title text not null check(length(title) between 1 and 160),
  content text not null default '' check(length(content) <= 50000),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists organization_resources_org_created_idx on public.organization_resources(organization_id,created_at desc);

create table if not exists public.billing_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  organization_id uuid references public.organizations(id) on delete cascade,
  stripe_customer_id text,
  stripe_subscription_id text unique,
  stripe_price_id text,
  plan text not null default 'free' check(plan in ('free','pro','team','enterprise')),
  status text not null default 'inactive',
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists billing_subscriptions_user_idx on public.billing_subscriptions(user_id,updated_at desc);

alter table public.developer_api_keys add column if not exists organization_id uuid references public.organizations(id) on delete cascade;
create index if not exists developer_api_keys_org_idx on public.developer_api_keys(organization_id,created_at desc) where organization_id is not null;

create table if not exists public.billing_events (
  stripe_event_id text primary key,
  event_type text not null,
  processing_status text not null default 'processing' check(processing_status in ('processing','processed','failed')),
  error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

create or replace function public.aurora_is_org_member(p_org_id uuid)
returns boolean language sql stable security definer set search_path=public
as $$ select exists(select 1 from public.organization_memberships m where m.organization_id=p_org_id and m.user_id=auth.uid()); $$;

alter table public.user_profiles enable row level security;
alter table public.organizations enable row level security;
alter table public.organization_memberships enable row level security;
alter table public.organization_invitations enable row level security;
alter table public.organization_resources enable row level security;
alter table public.billing_subscriptions enable row level security;
alter table public.billing_events enable row level security;

drop policy if exists user_profiles_select_own on public.user_profiles;
create policy user_profiles_select_own on public.user_profiles for select to authenticated using(user_id=auth.uid());
drop policy if exists user_profiles_select_org_member on public.user_profiles;
create policy user_profiles_select_org_member on public.user_profiles for select to authenticated
using (exists (
  select 1 from public.organization_memberships target
  join public.organization_memberships viewer on viewer.organization_id=target.organization_id
  where target.user_id=user_profiles.user_id and viewer.user_id=auth.uid()
));
drop policy if exists organizations_select_member on public.organizations;
create policy organizations_select_member on public.organizations for select to authenticated using(public.aurora_is_org_member(id));
drop policy if exists organization_memberships_select_member on public.organization_memberships;
create policy organization_memberships_select_member on public.organization_memberships for select to authenticated using(public.aurora_is_org_member(organization_id));
drop policy if exists organization_invitations_select_admin on public.organization_invitations;
create policy organization_invitations_select_admin on public.organization_invitations for select to authenticated using(exists(select 1 from public.organization_memberships m where m.organization_id=organization_invitations.organization_id and m.user_id=auth.uid() and m.role in ('owner','admin')));
drop policy if exists organization_resources_select_member on public.organization_resources;
create policy organization_resources_select_member on public.organization_resources for select to authenticated
using(public.aurora_is_org_member(organization_id));
drop policy if exists organization_resources_insert_nonviewer on public.organization_resources;
create policy organization_resources_insert_nonviewer on public.organization_resources for insert to authenticated
with check(created_by=auth.uid() and exists(select 1 from public.organization_memberships m where m.organization_id=organization_resources.organization_id and m.user_id=auth.uid() and m.role in ('owner','admin','member')));
drop policy if exists organization_resources_update_creator_or_admin on public.organization_resources;
create policy organization_resources_update_creator_or_admin on public.organization_resources for update to authenticated
using(exists(select 1 from public.organization_memberships m where m.organization_id=organization_resources.organization_id and m.user_id=auth.uid() and (m.role in ('owner','admin') or (m.role='member' and organization_resources.created_by=auth.uid()))))
with check(exists(select 1 from public.organization_memberships m where m.organization_id=organization_resources.organization_id and m.user_id=auth.uid() and (m.role in ('owner','admin') or (m.role='member' and organization_resources.created_by=auth.uid()))));
drop policy if exists organization_resources_delete_creator_or_admin on public.organization_resources;
create policy organization_resources_delete_creator_or_admin on public.organization_resources for delete to authenticated
using(exists(select 1 from public.organization_memberships m where m.organization_id=organization_resources.organization_id and m.user_id=auth.uid() and (m.role in ('owner','admin') or (m.role='member' and organization_resources.created_by=auth.uid()))));
drop policy if exists billing_subscriptions_select_own on public.billing_subscriptions;
create policy billing_subscriptions_select_own on public.billing_subscriptions for select to authenticated using(user_id=auth.uid());

revoke all on public.user_profiles,public.organizations,public.organization_memberships,public.organization_invitations,public.organization_resources,public.billing_subscriptions,public.billing_events from anon;
grant select on public.user_profiles to authenticated;
grant select on public.organizations,public.organization_memberships,public.organization_invitations,public.organization_resources,public.billing_subscriptions to authenticated;
grant insert,update,delete on public.organization_resources to authenticated;
revoke insert,update,delete on public.organizations,public.organization_memberships,public.organization_invitations,public.billing_subscriptions,public.billing_events from authenticated;
revoke all on public.billing_events from authenticated,anon;
grant all on public.user_profiles,public.organizations,public.organization_memberships,public.organization_invitations,public.organization_resources,public.billing_subscriptions,public.billing_events to service_role;
revoke all on function public.aurora_is_org_member(uuid) from public, anon;
grant execute on function public.aurora_is_org_member(uuid) to authenticated, service_role;

comment on table public.organizations is 'Organisation directory. Membership and invitation mutations are performed by authenticated Edge Functions using service-role credentials.';
comment on table public.organization_resources is 'Explicitly published organisation-shared notes, links and references; legacy personal records are not automatically shared.';
comment on table public.billing_subscriptions is 'Subscription entitlement mirror, updated only by verified Stripe webhook events.';
comment on table public.billing_events is 'Webhook event idempotency ledger; never readable by browser clients.';
