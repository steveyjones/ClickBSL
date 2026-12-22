-- 22 Dec 2026: the AtW review page's HTML lives in the database because it names clients (this repository is public). Applied live.
create table if not exists private.atw_panel (only_row boolean primary key default true check (only_row), html text not null, updated_at timestamptz not null default now());
revoke all on private.atw_panel from public, anon, authenticated;
create or replace function public.atw_panel_html() returns text language sql stable security definer set search_path to '' as $$ select html from private.atw_panel $$;
revoke all on function public.atw_panel_html() from public, anon, authenticated;
grant execute on function public.atw_panel_html() to service_role;
