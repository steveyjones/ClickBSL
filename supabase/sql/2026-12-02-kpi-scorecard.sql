-- KPI scorecard (applied via migration kpi_scorecard)
create table if not exists public.weekly_scorecards (
  id uuid primary key default gen_random_uuid(), week_start date not null unique,
  metrics jsonb not null default '{}'::jsonb, targets jsonb not null default '{}'::jsonb,
  wins text, issues text, notes text, author text,
  created_at timestamptz default now(), updated_at timestamptz default now());
alter table public.weekly_scorecards enable row level security;
create policy weekly_scorecards_staff on public.weekly_scorecards for all to authenticated using (private.is_staff()) with check (private.is_staff());
alter table public.meeting_actions add column if not exists week_start date;
-- app_settings.kpi_targets: {key:{label,target,dir:'up'|'down',fmt:'num'|'hrs'(minutes)|'gbp'|'pct'}}
