-- OPTIONAL: schedule autonomous-research once per day.
-- Enable pg_cron, pg_net and Vault in Supabase Extensions first.
-- Store the exact Edge Function base URL and CRON_SECRET in Vault; never hard-code the secret here.
-- Example Vault entries:
--   name = aurora_edge_functions_base_url, value = https://YOUR_PROJECT_REF.supabase.co/functions/v1
--   name = aurora_research_cron_secret, value = a-long-random-secret
-- Also set the same CRON_SECRET and AURORA_RESEARCH_ENABLED=true as Edge Function secrets.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Run this block only after creating both Vault secrets and deploying autonomous-research.
select cron.schedule(
  'aurora-daily-autonomous-research',
  '0 3 * * *',
  $$
    select net.http_post(
      url := (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = 'aurora_edge_functions_base_url'
        limit 1
      ) || '/autonomous-research',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-aurora-cron-secret', (
          select decrypted_secret
          from vault.decrypted_secrets
          where name = 'aurora_research_cron_secret'
          limit 1
        )
      ),
      body := jsonb_build_object('trigger', 'daily-schedule')
    );
  $$
);

-- To stop the schedule:
-- select cron.unschedule('aurora-daily-autonomous-research');
