-- Jan 2027 dashboard redesign.
-- 1. Finance can see whether the daily Xero check is connected and how its last run went (xero_connection is service-role only).
create or replace function public.finance_xero_status() returns jsonb
language plpgsql stable security definer set search_path to '' as $$
declare c record;
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  select (x.tenant_id is not null) as connected, x.last_checked_at, x.last_result into c
    from public.xero_connection x order by x.updated_at desc nulls last limit 1;
  return jsonb_build_object(
    'connected', coalesce(c.connected, false),
    'checked_at', c.last_checked_at,
    'error', c.last_result ->> 'error',
    'differences', case when jsonb_typeof(c.last_result -> 'differences') = 'array' then jsonb_array_length(c.last_result -> 'differences') else 0 end);
end $$;
revoke all on function public.finance_xero_status() from public, anon;
grant execute on function public.finance_xero_status() to authenticated;

-- 2. Steve (1 Jan 2027): the margin line is 35%, used by Finance and by Management's KPI colours.
update public.app_settings set value = jsonb_set(value, '{margin,target}', '35'::jsonb) where key = 'kpi_targets' and value ? 'margin';
