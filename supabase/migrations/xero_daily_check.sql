-- Daily read-only check that Xero matches the Finance dashboard (Steve approved 22 Dec 2026).
-- One row holds the Xero connection. Only the xero-check function (service role) can read it.
create table public.xero_connection (
  id int primary key default 1 check (id = 1),
  state text,
  state_expires_at timestamptz,
  tenant_id text,
  tenant_name text,
  refresh_token text,
  connected_at timestamptz,
  last_checked_at timestamptz,
  last_result jsonb,
  updated_at timestamptz not null default now()
);
alter table public.xero_connection enable row level security;
revoke all on public.xero_connection from public, anon, authenticated;
comment on table public.xero_connection is 'Read-only Xero connection for xero-check. No policies on purpose: service role only.';
insert into public.xero_connection (id) values (1);

-- 06:20 UTC every day, after the overnight check. Does nothing until Xero is connected.
select cron.schedule('xero-daily-check', '20 6 * * *', $$ select private.call_fn('xero-check', '{"action":"check"}'::jsonb) $$);
