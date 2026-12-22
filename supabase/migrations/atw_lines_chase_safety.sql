-- Access to Work follow-ups (8 Dec 2026, from George's calls)
-- 1. invoices.sent_from_finance / crm_send_alert_at: finance-crm marks sends from the Finance page; the hourly refresh
--    emails finance once if an AtW invoice turns up sent without it (someone pressed Send in the CRM).
-- 2. Invoice lines carry the interpreter's name, support type, timesheet start/finish and the timesheet quote
--    (rate, unit, time, premium, mileage, travel, expenses), so the CRM invoice can show "5 hrs at £50/hr" per day.
-- 3. private.working_days(a, b): Mon–Fri between two dates, less app_settings.bank_holidays (b inclusive, a exclusive).
--    finance.atw_chase_days (default 25): AtW invoices sent and unpaid this many working days go on the chase list
--    (Finance → Access to Work) and in the overnight health check.

alter table public.invoices add column if not exists sent_from_finance timestamptz, add column if not exists crm_send_alert_at timestamptz;

update public.app_settings set value = value || '{"atw_chase_days": 25}'::jsonb where key = 'finance' and not (value ? 'atw_chase_days');

create or replace function private.working_days(a date, b date) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from generate_series(a + 1, b, interval '1 day') d
  where extract(isodow from d) < 6
    and not (to_char(d, 'YYYY-MM-DD') = any (coalesce((select array(select jsonb_array_elements_text(value)) from app_settings where key = 'bank_holidays'), '{}')))
$$;

create or replace function private.create_invoices_core(p_to date, p_keys text[], p_by uuid) returns uuid[]
language plpgsql security definer set search_path = public as $function$
declare cfg jsonb; r record; inv uuid; ids uuid[] := '{}'; sub numeric; vr numeric; terms int;
begin
  select value into cfg from app_settings where key = 'finance';
  vr := coalesce((cfg->>'vat_rate')::numeric, 0); terms := coalesce((cfg->>'payment_terms_days')::int, 30);
  for r in
    select p->>'key' as k, min(p::text)::jsonb as payer, array_agg(id order by entry_date) as ledger_ids, min(entry_date) as d0, max(entry_date) as d1
    from (select l.id, l.entry_date, private.payer_for(l.booking_id, l.funding_id) p from ledger_entries l
          where l.entry_type in ('charge', 'adjustment') and l.status = 'posted' and l.invoice_id is null and l.entry_date <= p_to) c
    where p->>'kind' <> 'prepaid' and (p_keys is null or p->>'key' = any(p_keys))
    group by p->>'key'
  loop
    insert into invoices(payer_key, payer_kind, payer_name, payer_email, person_id, organisation_id, funding_id, po_number, atw_reference,
      period_start, period_end, status, issue_date, due_date, created_by)
    values (r.k, r.payer->>'kind', r.payer->>'name', r.payer->>'email', nullif(r.payer->>'person_id','')::uuid, nullif(r.payer->>'organisation_id','')::uuid,
      nullif(r.payer->>'funding_id','')::uuid, r.payer->>'po', r.payer->>'ref', r.d0, r.d1, 'draft', current_date, current_date + terms, p_by)
    returning id into inv;
    update ledger_entries set invoice_id = inv, status = 'invoiced' where id = any(r.ledger_ids);
    update bookings set status = 'invoiced' where id in (select booking_id from ledger_entries where id = any(r.ledger_ids) and entry_type = 'charge') and status = 'completed';
    select coalesce(sum(case when direction = 'credit' then -amount else amount end),0) into sub from ledger_entries where invoice_id = inv;
    update invoices set subtotal = sub, vat = round(sub * vr / 100, 2), total = sub + round(sub * vr / 100, 2),
      lines = (select jsonb_agg(jsonb_build_object('ledger_id', l.id, 'date', l.entry_date, 'reference', l.booking_reference,
                 'service', b.service, 'start_time', b.start_time, 'minutes', l.minutes, 'deaf_person', coalesce(b.deaf_person_name, b.client_name),
                 'amount', case when l.direction = 'credit' then -l.amount else l.amount end, 'description', l.description, 'adjustment', l.entry_type = 'adjustment',
                 'support_type', b.support_type,
                 'worker', nullif(trim(coalesce(w.first_name, '') || ' ' || coalesce(w.last_name, '')), ''),
                 'ts_start', t.start_time, 'ts_end', t.end_time, 'quote', t.quote,
                 'late_cancel', l.reference ~ '-LC') order by l.entry_date, b.start_time, l.reference)
               from ledger_entries l left join bookings b on b.id = l.booking_id
               left join lateral (select t.* from timesheets t where t.booking_id = l.booking_id and t.status = 'approved' and l.reference ~ '-C\d+$'
                                  order by t.submitted_at nulls last, t.id offset (substring(l.reference from '-C(\d+)$')::int - 1) limit 1) t on true
               left join people w on w.id = coalesce(t.interpreter_id, b.interpreter_id)
               where l.invoice_id = inv)
    where id = inv;
    ids := ids || inv;
  end loop;
  return ids;
end $function$;

-- Overnight check: add the AtW chase list
create or replace function private.health_check() returns jsonb
language plpgsql security definer set search_path = public as $function$
declare p jsonb := '[]'; n int; d text; since timestamptz := now() - interval '24 hours';
  chase int := coalesce((select (value->>'atw_chase_days')::int from app_settings where key = 'finance'), 25);
begin
  select count(*), string_agg(distinct coalesce(s.object,'?') || ': ' || left(coalesce(s.error,''), 140), '; ') into n, d from sync_log s
    where not s.ok and s.at > since and not exists (select 1 from sync_log t where t.ok and t.object = s.object and t.platform_id is not distinct from s.platform_id and t.at > s.at);
  if n > 0 then p := p || jsonb_build_object('area','CRM sync','count',n,'detail',left(d, 600)); end if;

  select count(*), string_agg(distinct coalesce(error_msg, 'HTTP ' || status_code), '; ') into n, d from net._http_response
    where created > since and (timed_out or error_msg is not null or status_code >= 500);
  if n > 0 then p := p || jsonb_build_object('area','Background calls','count',n,'detail',left(d, 400)); end if;

  select count(*), string_agg(distinct j.jobname || ': ' || left(coalesce(r.return_message,''), 120), '; ') into n, d
    from cron.job_run_details r join cron.job j on j.jobid = r.jobid where r.start_time > since and r.status = 'failed';
  if n > 0 then p := p || jsonb_build_object('area','Scheduled jobs','count',n,'detail',d); end if;

  select count(*), string_agg(payer_name || ': ' || left(crm_error, 100), '; ') into n, d from invoices where crm_error is not null and status <> 'void';
  if n > 0 then p := p || jsonb_build_object('area','Invoices not in the CRM','count',n,'detail',d); end if;

  select count(*), string_agg(coalesce(email,'?') || ' £' || coalesce(amount::text,'?') || ' (' || outcome || ')', '; ') into n, d from payment_events where outcome <> 'ok' and received_at > since;
  if n > 0 then p := p || jsonb_build_object('area','Payments not matched','count',n,'detail',d); end if;

  select count(*) into n from invoices where status in ('sent','part_paid') and due_date < current_date - 14 and payer_kind <> 'atw';
  if n > 0 then p := p || jsonb_build_object('area','Invoices overdue by 2+ weeks','count',n,'detail','See Finance → Invoices'); end if;

  select count(*), string_agg(payer_name || coalesce(' (INV ' || invoice_number || ')', '') || ', sent ' || to_char(sent_at, 'DD Mon'), '; ') into n, d
    from invoices where payer_kind = 'atw' and status in ('sent','part_paid') and sent_at is not null and private.working_days(sent_at::date, current_date) >= chase;
  if n > 0 then p := p || jsonb_build_object('area','Access to Work invoices to chase (' || chase || '+ working days unpaid)','count',n,'detail',left(d, 600)); end if;

  select count(*), string_agg(distinct trim(coalesce(pp.first_name,'') || ' ' || coalesce(pp.last_name,'')), ', ') into n, d
    from bookings b join people pp on pp.id in (b.interpreter_id, b.coworker_id)
    where b.status in ('confirmed','offered') and b.start_date >= current_date and b.start_date < current_date + 14
      and private.compliance_block(pp.id, b.start_date, b.support_type) is not null;
  if n > 0 then p := p || jsonb_build_object('area','Booked interpreters/CSWs with documents expiring before the session','count',n,'detail',d); end if;

  insert into system_health (ok, problems) values (jsonb_array_length(p) = 0, p);
  delete from system_health where checked_at < now() - interval '90 days';
  if jsonb_array_length(p) > 0 then perform private.call_fn('finance-crm', '{"action":"health_alert"}'); end if;
  return p;
end $function$;

revoke all on function private.working_days(date, date) from public, anon, authenticated;
