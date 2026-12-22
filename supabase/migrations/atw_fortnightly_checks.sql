-- Access to Work: fortnightly invoices, a check before sending, and the manager heads-up (8 Dec 2026)
--
-- funding_accounts.manager_name / manager_email: the person Access to Work emails to confirm the claim.
-- invoices.check_issues: problems found by private.atw_invoice_issues(); an AtW invoice with issues can't be sent
--   (finance-crm "send" re-checks) unless finance overrides with a reason (check_override, logged in settings_history).
-- invoices.manager_notified_at: when the heads-up went to the manager (once per invoice).
-- app_settings.finance.atw_cycle ('fortnightly' | 'monthly') and atw_anchor (a Monday the fortnights count from).
-- Cron finance-atw-fortnightly: Mondays 7:35 UTC (after the 7:05 monthly run, so the two never write settings at once); runs only on anchor fortnights, and only when auto_invoices is on.

alter table public.funding_accounts add column if not exists manager_name text, add column if not exists manager_email text;
alter table public.invoices add column if not exists check_issues jsonb not null default '[]',
  add column if not exists checked_at timestamptz, add column if not exists check_override text,
  add column if not exists manager_notified_at timestamptz;

update public.app_settings set value = value || jsonb_build_object('atw_cycle', 'fortnightly', 'atw_anchor', '2026-12-14')
where key = 'finance' and not (value ? 'atw_cycle');

-- What's wrong with an AtW invoice (empty array = good to send)
create or replace function private.atw_invoice_issues(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare i invoices; f funding_accounts; iss jsonb := '[]'; n int; d text; want uuid;
begin
  select * into i from invoices where id = p_id;
  if not found or i.payer_kind <> 'atw' then return '[]'; end if;
  if i.funding_id is not null then select * into f from funding_accounts where id = i.funding_id; end if;
  if f.id is null then return jsonb_build_array('No Access to Work funding account linked'); end if;

  if coalesce(trim(i.atw_reference), '') = '' then iss := iss || to_jsonb('No Access to Work award reference on the funding account'::text); end if;

  if f.start_date is null or f.end_date is null then
    iss := iss || to_jsonb('Award start or end date missing'::text);
  else
    select count(*), string_agg(distinct coalesce(l.booking_reference, l.reference) || ' (' || to_char(l.entry_date, 'DD Mon YYYY') || ')', ', ') into n, d
    from ledger_entries l where l.invoice_id = i.id and (l.entry_date < f.start_date or l.entry_date > f.end_date);
    if n > 0 then iss := iss || to_jsonb(format('Outside the award dates (%s to %s): %s', to_char(f.start_date, 'DD Mon YYYY'), to_char(f.end_date, 'DD Mon YYYY'), d)); end if;
  end if;

  -- amount_remaining already counts this invoice's charges
  if f.award_amount is null then iss := iss || to_jsonb('Award amount missing'::text);
  elsif f.amount_remaining < 0 then iss := iss || to_jsonb(format('Award overspent by £%s (award £%s)', to_char(-f.amount_remaining, 'FM999990.00'), to_char(f.award_amount, 'FM999990.00')));
  end if;

  -- the price locked on each booking must be the card this award should use
  want := coalesce((select c.id from rate_cards c where c.id = f.rate_card_id and c.status = 'active'),
                   (select id from rate_cards where kind = 'customer' and status = 'active' and 'atw' = any(default_for) order by created_at limit 1),
                   (select id from rate_cards where kind = 'customer' and is_standard and status = 'active'));
  select count(*), string_agg(distinct b.reference, ', ') into n, d
  from ledger_entries l join bookings b on b.id = l.booking_id
  where l.invoice_id = i.id and l.entry_type = 'charge' and (b.rate_card_id is null or b.rate_card_id is distinct from want);
  if n > 0 then iss := iss || to_jsonb('Not priced on this award''s rate card: ' || d); end if;

  -- session charges need an approved timesheet (late-cancellation charges don't)
  select count(*), string_agg(distinct l.booking_reference, ', ') into n, d
  from ledger_entries l where l.invoice_id = i.id and l.entry_type = 'charge' and l.reference ~ '-C\d+$'
    and not exists (select 1 from timesheets t where t.booking_id = l.booking_id and t.status = 'approved');
  if n > 0 then iss := iss || to_jsonb('No approved timesheet: ' || d); end if;

  -- a booking already on another live invoice
  select count(*), string_agg(distinct l.booking_reference || ' (invoice ' || coalesce(o.invoice_number, 'draft') || ')', ', ') into n, d
  from ledger_entries l join ledger_entries l2 on l2.booking_id = l.booking_id and l2.id <> l.id and l2.entry_type = 'charge'
       and l2.invoice_id is not null and l2.invoice_id <> i.id and (l2.reference ~ '-LC') = (l.reference ~ '-LC')
     join invoices o on o.id = l2.invoice_id and o.status <> 'void'
  where l.invoice_id = i.id and l.entry_type = 'charge';
  if n > 0 then iss := iss || to_jsonb('Already invoiced: ' || d); end if;

  if coalesce(trim(i.payer_email), '') = '' then iss := iss || to_jsonb('No client email'::text); end if;
  if coalesce(trim(f.manager_email), '') = '' then iss := iss || to_jsonb('No manager email on the funding account'::text); end if;
  return iss;
end $$;

-- Re-check and store; finance, or the service role (finance-crm)
create or replace function public.atw_check_invoice(p_id uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare iss jsonb;
begin
  if not (private.is_finance() or coalesce(auth.role(), '') = 'service_role') then raise exception 'Finance only'; end if;
  iss := private.atw_invoice_issues(p_id);
  update invoices set check_issues = iss, checked_at = now() where id = p_id and payer_kind = 'atw';
  return iss;
end $$;

-- Send anyway: finance gives a reason, logged
create or replace function public.atw_override_check(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare i invoices;
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Give a reason'; end if;
  select * into i from invoices where id = p_id and payer_kind = 'atw';
  if not found then raise exception 'Not an Access to Work invoice'; end if;
  update invoices set check_override = trim(p_reason) where id = p_id;
  insert into settings_history (key, old_value, new_value, changed_by)
  values ('atw_check_override:' || p_id, jsonb_build_object('issues', i.check_issues), jsonb_build_object('reason', trim(p_reason), 'payer', i.payer_name), (private.me()).id);
end $$;

-- Manager details, finance only
create or replace function public.set_funding_manager(p_funding uuid, p_name text, p_email text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  if nullif(trim(p_email), '') is not null and trim(p_email) !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'That email doesn''t look right'; end if;
  update funding_accounts set manager_name = nullif(trim(p_name), ''), manager_email = lower(nullif(trim(p_email), '')) where id = p_funding;
  -- re-check any unsent AtW invoices on this award
  update invoices set check_issues = private.atw_invoice_issues(id), checked_at = now() where funding_id = p_funding and payer_kind = 'atw' and status = 'draft';
end $$;

-- Check every new AtW invoice as it's created
create or replace function private.atw_check_new() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.payer_kind = 'atw' and new.status = 'draft' and new.checked_at is null and jsonb_array_length(coalesce(new.lines, '[]')) > 0 then
    new.check_issues := private.atw_invoice_issues(new.id); new.checked_at := now();
  end if;
  return new;
end $$;
drop trigger if exists t_invoices_atw_check on public.invoices;
create trigger t_invoices_atw_check before update of lines on public.invoices for each row execute function private.atw_check_new();

-- Monthly run leaves AtW to the fortnightly run (when atw_cycle = 'fortnightly')
create or replace function private.monthly_invoice_run() returns integer
language plpgsql security definer set search_path = public as $$
declare to_d date := date_trunc('month', current_date)::date - 1; keys text[]; ids uuid[];
  fortnightly boolean := coalesce((select value->>'atw_cycle' from app_settings where key = 'finance'), 'fortnightly') = 'fortnightly';
begin
  select array_agg(distinct p->>'key') into keys
  from (select private.payer_for(l.booking_id, l.funding_id) p from ledger_entries l
        where l.entry_type in ('charge','adjustment') and l.status = 'posted' and l.invoice_id is null and l.entry_date <= to_d) c
  where p->>'kind' <> 'prepaid' and coalesce(p->>'email','') <> '' and not (fortnightly and p->>'kind' = 'atw');
  if keys is not null then ids := private.create_invoices_core(to_d, keys, null); end if;
  perform private.call_fn('finance-crm', jsonb_build_object('action', 'monthly_run', 'created', coalesce(array_length(ids, 1), 0)));
  return coalesce(array_length(ids, 1), 0);
end $$;

-- Fortnightly AtW run: everything up to yesterday (Sunday), one invoice per award
create or replace function private.atw_fortnightly_run(p_force boolean default false) returns integer
language plpgsql security definer set search_path = public as $$
declare cfg jsonb; anchor date; to_d date := current_date - 1; keys text[]; ids uuid[];
begin
  select value into cfg from app_settings where key = 'finance';
  if coalesce(cfg->>'atw_cycle', 'fortnightly') <> 'fortnightly' then return 0; end if;
  anchor := coalesce((cfg->>'atw_anchor')::date, date '2026-12-14');
  if not p_force and (current_date < anchor or ((current_date - anchor) % 14) <> 0) then return 0; end if;
  select array_agg(distinct p->>'key') into keys
  from (select private.payer_for(l.booking_id, l.funding_id) p from ledger_entries l
        where l.entry_type in ('charge','adjustment') and l.status = 'posted' and l.invoice_id is null and l.entry_date <= to_d) c
  where p->>'kind' = 'atw';
  if keys is not null then ids := private.create_invoices_core(to_d, keys, null); end if;
  perform private.call_fn('finance-crm', jsonb_build_object('action', 'atw_run', 'created', coalesce(array_length(ids, 1), 0)));
  return coalesce(array_length(ids, 1), 0);
end $$;

-- Finance can run it now from the Access to Work tab
create or replace function public.run_atw_invoices() returns integer
language plpgsql security definer set search_path = public as $$
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  return private.atw_fortnightly_run(true);
end $$;

revoke all on function private.atw_invoice_issues(uuid), private.atw_fortnightly_run(boolean) from public, anon, authenticated;
revoke all on function public.atw_check_invoice(uuid), public.atw_override_check(uuid, text), public.set_funding_manager(uuid, text, text), public.run_atw_invoices() from public, anon;
grant execute on function public.atw_check_invoice(uuid), public.atw_override_check(uuid, text), public.set_funding_manager(uuid, text, text), public.run_atw_invoices() to authenticated, service_role;

select cron.unschedule('finance-atw-fortnightly') where exists (select 1 from cron.job where jobname = 'finance-atw-fortnightly');
select cron.schedule('finance-atw-fortnightly', '35 7 * * 1',
  $c$ select private.atw_fortnightly_run() where coalesce((select (value->>'auto_invoices')::boolean from public.app_settings where key = 'finance'), false) $c$);
