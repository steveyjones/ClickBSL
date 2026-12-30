-- Entering an award letter (Steve, 26 Dec 2026): Finance > Access to Work > Enter award letter.
-- A person types in what the letter says and this saves it. (It first served an AI reader, removed 30 Dec 2026, hence the names.)
--  * save_award_letter(p): finance only. Updates an award, or starts a new one (a renewal, or a client's first award),
--    so last year's spending is never counted against this year's money.
--  * The letter itself isn't handled here: the page keeps it on the award through award_letters.sql, which must be applied first. settings_history keeps who saved it and the values that changed.

create or replace function public.can_read_award_letters()
 returns boolean language sql stable security definer set search_path to '' as $$ select private.is_finance() $$;
revoke all on function public.can_read_award_letters() from public, anon;
grant execute on function public.can_read_award_letters() to authenticated;

create or replace function public.save_award_letter(p jsonb)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare v jsonb := coalesce(p->'fields', '{}'); f funding_accounts; n funding_accounts; src funding_accounts; who people; k text; before jsonb; changed jsonb := '{}'; was jsonb := '{}'; is_new boolean := p->>'mode' = 'new';
  allowed text[] := array['atw_reference','award_letter_date','start_date','end_date','award_amount','hourly_rate','out_of_hours_rate','hours_allowed','hours_allowed_period','atw_adviser_name','atw_adviser_email'];
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  if coalesce(p->>'mode', '') not in ('update', 'new') then raise exception 'Choose where to save this'; end if;
  if jsonb_typeof(v) <> 'object' then raise exception 'Nothing to save'; end if;
  for k in select jsonb_object_keys(v) loop
    if not k = any(allowed) then raise exception 'Unknown field %', k; end if;
  end loop;

  if nullif(p->>'funding_id', '') is not null then
    select * into f from funding_accounts where id = (p->>'funding_id')::uuid and funding_type = 'atw' for update;
    if not found then raise exception 'That award wasn''t found'; end if;
    if not is_new then
      -- what the person saw when they opened the panel must still be what's stored
      for k in select jsonb_object_keys(coalesce(p->'seen', '{}')) loop
        if coalesce(to_jsonb(f)->k, 'null') is distinct from (p->'seen'->k) then
          raise exception 'Someone changed this award while you had it open. Close this, refresh, and read the letter again.';
        end if;
      end loop;
    end if;
  elsif not is_new then raise exception 'Choose an award'; end if;

  if is_new then
    src := f; -- the award being renewed, when there is one
    f := null;
    if src.id is not null then
      select * into who from people where id = src.holder_id;
    else
      select * into who from people where id = nullif(p->>'holder_id', '')::uuid and 'client' = any(roles);
      if not found then raise exception 'Choose a client'; end if;
    end if;
  end if;
  before := case when is_new then '{}'::jsonb else to_jsonb(f) end;
  n := jsonb_populate_record(f, (select coalesce(jsonb_object_agg(key, case when jsonb_typeof(value) = 'string' and trim(value #>> '{}') = '' then 'null'::jsonb else value end), '{}') from jsonb_each(v)));
  n.atw_adviser_email := lower(n.atw_adviser_email);
  if n.hours_allowed is null then n.hours_allowed_period := null; end if;

  if n.start_date is not null and n.end_date is not null and n.end_date <= n.start_date then raise exception 'The end date must be after the start date'; end if;
  if v ? 'award_amount' and n.award_amount is not null and (n.award_amount <= 0 or n.award_amount > 250000) then raise exception 'The award amount doesn''t look right'; end if;
  if v ? 'hourly_rate' and n.hourly_rate is not null and (n.hourly_rate <= 0 or n.hourly_rate > 500) then raise exception 'The hourly rate doesn''t look right'; end if;
  if v ? 'out_of_hours_rate' and n.out_of_hours_rate is not null and (n.out_of_hours_rate <= 0 or n.out_of_hours_rate > 500) then raise exception 'The out-of-hours rate doesn''t look right'; end if;
  if v ? 'hours_allowed' and n.hours_allowed is not null and (n.hours_allowed <= 0 or n.hours_allowed > 3000) then raise exception 'The hours don''t look right'; end if;
  if n.hours_allowed is not null and n.hours_allowed_period is null then raise exception 'Say if the hours are per week, month or year'; end if;
  if v ? 'atw_adviser_email' and n.atw_adviser_email is not null and n.atw_adviser_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'The adviser''s email doesn''t look right'; end if;

  if is_new then
    if n.start_date is null or n.end_date is null or n.award_amount is null then raise exception 'A new award needs a start date, an end date and an amount'; end if;
    if exists (select 1 from funding_accounts x where x.funding_type = 'atw' and x.holder_id = who.id and x.start_date = n.start_date and x.end_date = n.end_date) then
      raise exception 'This client already has an award with those dates. Update that one instead.';
    end if;
    insert into funding_accounts (reference, funding_type, status, holder_id, holder_name, organisation_id, payer_organisation, services_allowed, invoice_email, po_number, rate_card_id, manager_name, manager_email,
        atw_reference, award_letter_date, start_date, end_date, award_amount, amount_remaining, hourly_rate, out_of_hours_rate, hours_allowed, hours_allowed_period, atw_adviser_name, atw_adviser_email)
      values ('FA-' || upper(substr(md5(gen_random_uuid()::text), 1, 6)), 'atw', 'active', who.id, coalesce(src.holder_name, nullif(trim(concat_ws(' ', who.first_name, who.last_name)), '')), src.organisation_id, src.payer_organisation,
        coalesce(src.services_allowed, '{onsite,remote,on_demand}'), src.invoice_email, src.po_number, src.rate_card_id, src.manager_name, src.manager_email,
        n.atw_reference, n.award_letter_date, n.start_date, n.end_date, n.award_amount, n.award_amount, n.hourly_rate, n.out_of_hours_rate, n.hours_allowed, n.hours_allowed_period, n.atw_adviser_name, n.atw_adviser_email)
      returning * into f;
  else
    update funding_accounts set atw_reference = n.atw_reference, award_letter_date = n.award_letter_date, start_date = n.start_date, end_date = n.end_date, award_amount = n.award_amount,
      hourly_rate = n.hourly_rate, out_of_hours_rate = n.out_of_hours_rate, hours_allowed = n.hours_allowed, hours_allowed_period = n.hours_allowed_period,
      atw_adviser_name = n.atw_adviser_name, atw_adviser_email = n.atw_adviser_email,
      -- a sign-up waiting for its award letter becomes a live award once the money and dates are in
      status = case when status = 'pending' and n.award_amount is not null and n.start_date is not null and n.end_date >= current_date then 'active' else status end
      where id = f.id returning * into f;
  end if;
  perform private.recalc_funding(f.id);
  update invoices set check_issues = private.atw_invoice_issues(id), checked_at = now() where funding_id = f.id and payer_kind = 'atw' and status = 'draft';

  select * into f from funding_accounts where id = f.id;
  foreach k in array allowed || 'status'::text loop
    if (to_jsonb(f)->k) is distinct from coalesce(before->k, 'null'::jsonb) then
      changed := changed || jsonb_build_object(k, to_jsonb(f)->k);
      was := was || jsonb_build_object(k, before->k);
    end if;
  end loop;
  insert into settings_history (key, old_value, new_value, changed_by) values ('award_letter:' || f.reference, was, changed, (private.me()).id);
  return jsonb_build_object('id', f.id, 'reference', f.reference, 'status', f.status, 'remaining', f.amount_remaining, 'changed', changed);
end $function$;
revoke all on function public.save_award_letter(jsonb) from public, anon;
grant execute on function public.save_award_letter(jsonb) to authenticated;
