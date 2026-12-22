-- Applied live 15 Dec 2026 (version 20261215170704).
-- Access to Work invoices now cover the 1st-14th and the 15th-month end (Sally/Steve, 15 Dec 2026).
-- Drafts are made on the 15th (for the 1st-14th) and on the 1st (for the 15th-end of last month); a session counts on the day it starts.
create or replace function private.atw_fortnightly_run(p_force boolean default false)
 returns integer
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare cfg jsonb; to_d date := current_date - 1; keys text[]; ids uuid[];
begin
  select value into cfg from app_settings where key = 'finance';
  if coalesce(cfg->>'atw_cycle', 'half_monthly') <> 'half_monthly' then return 0; end if;
  if not p_force and extract(day from current_date) not in (1, 15) then return 0; end if;
  select array_agg(distinct p->>'key') into keys
  from (select private.payer_for(l.booking_id, l.funding_id) p from ledger_entries l
        where l.entry_type in ('charge','adjustment') and l.status = 'posted' and l.invoice_id is null and l.entry_date <= to_d) c
  where p->>'kind' = 'atw';
  if keys is not null then ids := private.create_invoices_core(to_d, keys, null); end if;
  perform private.call_fn('finance-crm', jsonb_build_object('action', 'atw_run', 'created', coalesce(array_length(ids, 1), 0)));
  return coalesce(array_length(ids, 1), 0);
end $function$;

update public.app_settings set value = (value - 'atw_anchor') || jsonb_build_object('atw_cycle', 'half_monthly') where key = 'finance';

select cron.alter_job((select jobid from cron.job where jobname = 'finance-atw-fortnightly'), schedule := '35 7 1,15 * *');
