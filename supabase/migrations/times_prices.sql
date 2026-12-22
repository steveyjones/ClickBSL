-- Stage 3 of the Bookings dashboard feedback (22 Dec 2026): staff can move a booking before the session and correct the
-- worked times after it, and people with finance access can agree a one-off price for one booking.

-- 1. One-off prices. charge: the client's price for the whole session, shared between the interpreters on the timesheets.
-- pay: one person's pay for the session. Both replace the time price only; mileage, travel and expenses are still added.
create table if not exists public.booking_prices (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  side text not null check (side in ('charge', 'pay')),
  person_id uuid references public.people(id) on delete cascade,
  amount numeric not null check (amount >= 0 and amount <= 20000),
  reason text not null,
  set_by uuid references public.people(id) on delete set null,
  set_by_name text,
  set_at timestamptz not null default now(),
  check ((side = 'charge') = (person_id is null))
);
create unique index if not exists booking_prices_one on public.booking_prices (booking_id, side, coalesce(person_id, '00000000-0000-0000-0000-000000000000'));
alter table public.booking_prices enable row level security;
revoke all on public.booking_prices from anon, authenticated;
grant select on public.booking_prices to authenticated;
drop policy if exists booking_prices_staff_read on public.booking_prices;
create policy booking_prices_staff_read on public.booking_prices for select to authenticated using ((select private.is_staff()));

create or replace function private.fixed_charge(p_booking uuid) returns numeric language sql stable security definer set search_path to 'public' as $$
  select amount from booking_prices where booking_id = p_booking and side = 'charge' $$;
create or replace function private.fixed_pay(p_booking uuid, p_person uuid) returns jsonb language sql stable security definer set search_path to 'public' as $$
  select coalesce((select jsonb_build_object('_fixed', amount) from booking_prices where booking_id = p_booking and side = 'pay' and person_id = p_person), '{}') $$;
revoke all on function private.fixed_charge(uuid), private.fixed_pay(uuid, uuid) from public, anon, authenticated;

-- The pricing functions pick the one-off price up through "_fixed". They are edited in place, and this stops if one isn't as expected.
create or replace function pg_temp.patch(fn regprocedure, variadic swaps text[]) returns void language plpgsql as $$
declare d text := pg_get_functiondef(fn); i int;
begin
  if position('fixed_' in d) > 0 or position('_fixed' in d) > 0 then return; end if; -- already done
  for i in 1 .. array_length(swaps, 1) / 2 loop
    if length(d) - length(replace(d, swaps[2 * i - 1], '')) <> length(swaps[2 * i - 1]) then raise exception '% has changed: expected "%" once', fn, swaps[2 * i - 1]; end if;
    d := replace(d, swaps[2 * i - 1], swaps[2 * i]);
  end loop;
  execute d;
end $$;

do $do$ begin
  perform pg_temp.patch('private.price_session(jsonb,text,text,text,int,timestamptz,timestamptz,boolean)',
    $a$  if p_starts is not null then
    loc :=$a$,
    $b$  if pr ? '_fixed' then -- a one-off price agreed for this booking (booking_prices)
    return jsonb_build_object('billable', bm, 'unit', 'agreed price', 'premium_pct', 0, 'premium', null, 'amount', round((pr->>'_fixed')::numeric, 2),
      'hourly', null, 'per_minute', null, 'premium_hourly', null);
  end if;
  if p_starts is not null then
    loc :=$b$);
  perform pg_temp.patch('private.customer_prices(bookings)',
    $a$return pr || jsonb_build_object('_card', card, '_version', v.id);$a$,
    $b$fr := private.fixed_charge(b.id);
  return pr || jsonb_build_object('_card', card, '_version', v.id)
    || case when fr is null then '{}' else jsonb_build_object('_fixed', round(fr / greatest(coalesce(b.interpreters_needed, 1), 1), 2)) end;$b$);
  perform pg_temp.patch('private.quote_timesheet(uuid)',
    $a$  c := private.price_session($a$,
    $b$  -- an odd penny on a shared price goes to the second interpreter's half
  if cp ? '_fixed' and b.interpreters_needed = 2 and t.interpreter_id = b.coworker_id then cp := cp || jsonb_build_object('_fixed', private.fixed_charge(b.id) - (cp->>'_fixed')::numeric); end if;
  pp := pp || private.fixed_pay(b.id, t.interpreter_id);
  c := private.price_session($b$);
  perform pg_temp.patch('public.booking_estimate(uuid,uuid[])',
    $a$else private.pay_prices(who, b.start_date) end;$a$, $b$else private.pay_prices(who, b.start_date) || private.fixed_pay(b.id, who) end;$b$);
  perform pg_temp.patch('private.late_cancel_terms(bookings,timestamptz,boolean)',
    $a$pp := private.pay_prices(who, b.start_date);$a$, $b$pp := private.pay_prices(who, b.start_date) || private.fixed_pay(b.id, who);$b$);
  perform pg_temp.patch('public.my_offer_pay()',
    $a$select bo.id as oid,$a$, $b$select bo.id as oid, b.id as bid,$b$,
    $a$pp := private.pay_prices(me, o.start_date);$a$, $b$pp := private.pay_prices(me, o.start_date) || private.fixed_pay(o.bid, me);$b$,
    $a$pay_rate := (p->>'hourly')::numeric;$a$, -- the app shows time x rate, so give it the rate that makes the agreed pay
    $b$pay_rate := case when pp ? '_fixed' then round((p->>'amount')::numeric * 60 / greatest((p->>'billable')::int, 1), 2) else (p->>'hourly')::numeric end;$b$);
end $do$;

create or replace function private.booking_charge_estimate(b bookings) returns numeric language sql stable security definer set search_path to 'public' as $$
  select coalesce(private.fixed_charge(b.id),
    coalesce((private.price_session(private.customer_prices(b), b.support_type::text, b.service::text, b.appointment_type::text,
      coalesce(b.duration_minutes, 60), b.starts_at, b.created_at, coalesce(b.interpreters_needed, 1) > 1)->>'amount')::numeric, 0)
    * greatest(coalesce(b.interpreters_needed, 1), 1)) $$;

-- 2. Work the figures out again after a price or a worked time changes. Before approval that is only the saved quote.
-- After approval the ledger lines are replaced (old ones void, never edited), unless they are already on an invoice or pay run.
create or replace function private.requote_booking(p_booking uuid) returns void language plpgsql security definer set search_path to 'public' as $$
declare b bookings; t timesheets; qt jsonb; n int := 0; side text; l ledger_entries; amt numeric; mins int; again int;
        tot_c numeric := 0; tot_p numeric := 0; tot_i numeric := 0; worked int := 0;
begin
  select * into b from bookings where id = p_booking;
  if b.status in ('invoiced', 'paid') then raise exception 'This booking is already invoiced. Use Finance → Adjustments instead.'; end if;
  if b.status <> 'completed' then
    for t in select * from timesheets where booking_id = b.id and status in ('submitted', 'confirmed', 'disputed') loop
      perform private.save_timesheet_quote(t.id, private.quote_timesheet(t.id));
    end loop;
    return;
  end if;
  for t in select * from timesheets where booking_id = b.id and status = 'approved' order by submitted_at loop -- same order as approve_timesheet
    n := n + 1; qt := private.quote_timesheet(t.id);
    foreach side in array array['C', 'P'] loop
      l := null;
      select * into l from ledger_entries where booking_id = b.id and status <> 'void'
        and (reference = 'LE-' || b.reference || '-' || side || n or reference like 'LE-' || b.reference || '-R%-' || side || n);
      amt := (qt->>case side when 'C' then 'charge' else 'payout' end)::numeric; mins := (qt->>'billable')::int;
      continue when l.id is not null and l.amount = amt and (l.minutes = mins or side = 'P');
      continue when l.id is null and (side = 'C' or amt = 0);
      if l.id is not null and (l.invoice_id is not null or l.pay_statement_id is not null or l.status in ('invoiced', 'paid')) then
        raise exception '%', case side when 'C' then 'The client''s charge is already on an invoice. Use Finance → Adjustments instead.' else 'The interpreter''s pay is already in a pay run. Use Finance → Adjustments instead.' end; end if;
      select count(*) + 1 into again from ledger_entries where booking_id = b.id and status = 'void'
        and (reference = 'LE-' || b.reference || '-' || side || n or reference like 'LE-' || b.reference || '-R%-' || side || n);
      if l.id is not null then update ledger_entries set status = 'void' where id = l.id; again := again + 1; end if;
      continue when side = 'P' and amt = 0;
      insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description, person_id, created_by)
      values ('LE-' || b.reference || '-R' || again || '-' || side || n, case side when 'C' then 'charge' else 'interpreter_payout' end::ledger_type, case side when 'C' then 'debit' else 'credit' end::ledger_direction,
        amt, mins, coalesce(b.start_date, current_date), case side when 'C' then 'posted' else 'pending' end::ledger_status, b.id, case when side = 'C' then coalesce(l.funding_id, b.funding_id) end, b.reference, case when side = 'C' then l.funding_reference end,
        case side when 'C' then 'Charge: ' || mins || ' min' || coalesce(' (' || nullif(qt->>'client_unit', 'hourly') || ')', '') || coalesce(', ' || (qt->>'client_premium'), '')
            || case when (qt->>'client_mileage')::numeric > 0 then ', mileage' else '' end || case when (qt->>'client_expenses')::numeric > 0 then ', expenses' else '' end
          else 'Pay to ' || coalesce(private.person_name(t.interpreter_id), 'interpreter') end,
        case when side = 'P' then t.interpreter_id end, (private.me()).id);
    end loop;
    perform private.save_timesheet_quote(t.id, qt);
    tot_c := tot_c + (qt->>'charge')::numeric; tot_p := tot_p + (qt->>'payout')::numeric; tot_i := tot_i + coalesce((qt->>'internal_cost')::numeric, 0); worked := greatest(worked, t.worked_minutes);
  end loop;
  if n = 0 then raise exception 'This booking has no itemised timesheet. Use Finance → Adjustments instead.'; end if;
  update bookings set charge_total = tot_c, interpreter_fee = tot_p, internal_cost = nullif(tot_i, 0), actual_minutes = worked where id = b.id;
end $$;
revoke all on function private.requote_booking(uuid) from public, anon, authenticated;

-- 3. Set, change or (amount left out) remove a one-off price. Finance access only. Access to Work is always billed at the award letter's rate.
create or replace function public.staff_set_price(p_booking uuid, p jsonb) returns void language plpgsql security definer set search_path to 'public' as $$
declare b bookings; side text := p->>'side'; who uuid := nullif(p->>'person', '')::uuid; amt numeric := round(nullif(p->>'amount', '')::numeric, 2);
        why text := btrim(coalesce(p->>'reason', '')); was numeric; me people; is_atw boolean;
begin
  if not private.is_finance() then raise exception 'Only people with Finance access can change prices'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'booking not found'; end if;
  if b.status = 'cancelled' then raise exception 'This booking is cancelled'; end if;
  if b.status in ('invoiced', 'paid') then raise exception 'This booking is already invoiced. Use Finance → Adjustments instead.'; end if;
  if side is null or side not in ('charge', 'pay') then raise exception 'Choose the client price or the interpreter''s pay'; end if;
  if side = 'charge' then
    who := null;
    is_atw := coalesce(b.funding_type = 'atw', false) or exists (select 1 from funding_accounts f where f.id = private.booking_funding(b) and f.funding_type = 'atw');
    if is_atw and amt is not null then raise exception 'Access to Work bookings are always charged at the award letter rate'; end if;
  else
    if who is null then raise exception 'Choose the interpreter'; end if;
    if amt is not null and who is distinct from b.interpreter_id and who is distinct from b.coworker_id and not exists (select 1 from booking_offers where booking_id = b.id and interpreter_id = who and status = 'sent') then
      raise exception 'They aren''t on this booking and don''t have an open offer'; end if;
    if amt is not null and exists (select 1 from people where id = who and employment = 'employed') then raise exception '% is employed, so isn''t paid per booking', private.person_name(who); end if;
  end if;
  if amt is not null and (amt < 0 or amt > 20000) then raise exception 'Enter an amount from 0 to 20,000'; end if;
  if amt is not null and length(why) < 5 then raise exception 'Give a reason (at least a few words)'; end if;
  select amount into was from booking_prices x where x.booking_id = b.id and x.side = (staff_set_price.p->>'side') and x.person_id is not distinct from who;
  if amt is null and was is null then raise exception 'There is no one-off price to remove'; end if;
  delete from booking_prices x where x.booking_id = b.id and x.side = (staff_set_price.p->>'side') and x.person_id is not distinct from who;
  if amt is not null then
    select * into me from private.me();
    insert into booking_prices (booking_id, side, person_id, amount, reason, set_by, set_by_name)
    values (b.id, p->>'side', who, amt, left(why, 500), me.id, private.person_name(me.id));
  end if;
  if b.status in ('timesheet_in', 'completed') then perform private.requote_booking(b.id); end if;
  perform private.recalc_reservation(private.booking_funding(b));
  perform private.log_booking(b.id, 'price_set', null, nullif(why, ''), jsonb_build_object('side', p->>'side', 'person', private.person_name(who), 'was', was, 'amount', amt));
end $$;

-- 4. Correct the worked times on a timesheet, before or after it is approved (e.g. the interpreter stayed 30 minutes longer).
create or replace function public.staff_change_worked(p_ts uuid, p jsonb) returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare t timesheets; b bookings; st time; en time; brk int := coalesce(nullif(p->>'break_minutes', '')::int, 0); worked int; q jsonb;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  select * into t from timesheets where id = p_ts;
  select * into b from bookings where id = t.booking_id for update;
  if b.id is null then raise exception 'timesheet not found'; end if;
  select * into t from timesheets where id = p_ts for update;
  if t.status = 'rejected' then raise exception 'This timesheet was sent back, so wait for the new one'; end if;
  if b.status not in ('timesheet_in', 'completed') then raise exception 'This booking is already invoiced. Use Finance → Adjustments instead.'; end if;
  if coalesce(p->>'start_time', '') !~ '^\d{1,2}:\d{2}$' or coalesce(p->>'end_time', '') !~ '^\d{1,2}:\d{2}$' then raise exception 'Enter the start and finish times'; end if;
  st := (p->>'start_time')::time; en := (p->>'end_time')::time;
  worked := (extract(epoch from (en - st)) / 60)::int; if worked <= 0 then worked := worked + 1440; end if;
  if brk < 0 or worked - brk <= 0 then raise exception 'Check the start, finish and break'; end if;
  worked := worked - brk;
  if (t.start_time, t.end_time, t.break_minutes, t.worked_minutes) is not distinct from (to_char(st, 'HH24:MI'), to_char(en, 'HH24:MI'), brk, worked) then raise exception 'Nothing has changed'; end if;
  -- if the client had agreed the old times, they haven't agreed these
  update timesheets set start_time = to_char(st, 'HH24:MI'), end_time = to_char(en, 'HH24:MI'), break_minutes = brk, worked_minutes = worked,
         status = case when status = 'confirmed' then 'submitted' else status end, client_confirmed_at = case when status = 'confirmed' then null else client_confirmed_at end where id = t.id;
  perform private.requote_booking(b.id);
  update bookings set actual_minutes = (select max(worked_minutes) from timesheets where booking_id = b.id and status <> 'rejected') where id = b.id;
  select quote into q from timesheet_quotes where timesheet_id = t.id;
  perform private.log_booking(b.id, 'worked_changed', null, p->>'note', jsonb_build_object('person', private.person_name(t.interpreter_id),
    'from', coalesce(t.start_time || '–' || t.end_time || ', ', '') || t.worked_minutes || ' min', 'to', to_char(st, 'HH24:MI') || '–' || to_char(en, 'HH24:MI') || ', ' || worked || ' min', 'charge', q->'charge', 'pay', q->'payout'));
  return jsonb_build_object('worked', worked, 'billed', q->'billable', 'charge', q->'charge', 'pay', q->'payout');
end $$;

-- 5. Move a booking or change its length before it starts. keep: whoever is booked has already agreed; otherwise they are asked to accept again.
create or replace function public.staff_change_time(p_booking uuid, p jsonb) returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare b bookings; nb bookings; pro uuid; o booking_offers; r record; why text; clash text; s timestamptz; e timestamptz; changes text[] := '{}'; pros uuid[]; keep boolean := coalesce((p->>'keep')::boolean, false);
        ver uuid; asked text[] := '{}'; resent int := 0; dropped text[] := '{}';
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'booking not found'; end if;
  if b.status not in ('requested', 'offered', 'unfilled', 'confirmed') or b.service = 'on_demand' then raise exception 'This booking''s time can''t be changed'; end if;
  if b.starts_at <= now() then raise exception 'This session has started. Correct the times on the timesheet once it''s in.'; end if;
  nb := b;
  nb.start_date := coalesce(nullif(p->>'start_date', '')::date, b.start_date); nb.start_time := coalesce(nullif(btrim(p->>'start_time'), ''), b.start_time);
  nb.duration_minutes := coalesce(nullif(p->>'duration_minutes', '')::int, b.duration_minutes);
  if nb.start_date is null or coalesce(nb.start_time, '') !~ '^\d{1,2}:\d{2}$' then raise exception 'Choose a date and a start time'; end if;
  nb.start_time := to_char(nb.start_time::time, 'HH24:MI');
  if nb.duration_minutes is null or nb.duration_minutes < 15 or nb.duration_minutes > 720 then raise exception 'Choose a length between 15 minutes and 12 hours'; end if;
  s := (nb.start_date::text || ' ' || nb.start_time || ':00')::timestamp at time zone 'Europe/London'; e := s + make_interval(mins => nb.duration_minutes);
  if s <= now() then raise exception 'The new time needs to be in the future'; end if;
  if s is distinct from b.starts_at then changes := array_append(changes, 'time'); end if;
  if nb.duration_minutes is distinct from b.duration_minutes then changes := array_append(changes, 'length'); end if;
  if cardinality(changes) = 0 then raise exception 'Nothing has changed'; end if;
  pros := array_remove(array[b.interpreter_id, b.coworker_id], null);
  foreach pro in array pros loop
    why := private.compliance_block(pro, nb.start_date, b.support_type);
    if why is null then
      select reference into clash from bookings x where x.id <> b.id and pro in (x.interpreter_id, x.coworker_id) and x.status <> 'cancelled'
        and x.starts_at < e and x.starts_at + make_interval(mins => coalesce(x.duration_minutes, 60)) > s limit 1;
      if clash is not null then why := 'already booked then (' || clash || ')';
      elsif exists (select 1 from availability a where a.interpreter_id = pro and a.kind = 'unavailable' and a.starts_at < e and a.ends_at > s) then why := 'marked as unavailable then'; end if;
    end if;
    if why is not null then raise exception '% can''t do the new time: %. Take them off this booking first, or choose another time.', private.person_name(pro), why; end if;
  end loop;
  -- the price list is fixed when a booking is confirmed; a new date uses the list for that date
  ver := b.rate_version_id;
  if ver is not null and nb.start_date is distinct from b.start_date then ver := coalesce((private.card_version(b.rate_card_id, nb.start_date)).id, ver); end if;
  if keep or cardinality(pros) = 0 then
    update bookings set start_date = nb.start_date, start_time = nb.start_time, duration_minutes = nb.duration_minutes, rate_version_id = ver,
      status = case when status = 'unfilled' then 'requested'::booking_status else status end where id = b.id returning * into nb;
  else
    foreach pro in array pros loop
      -- a new token, so the link in the old email can't accept the new time; the message below asks them to accept again
      update booking_offers set status = 'sent', token = default, responded_at = null, sent_at = now(), expires_at = s, alerted_at = now(), reasons = coalesce(reasons, '{}') || 'Asked again after the time changed'::text
       where booking_id = b.id and interpreter_id = pro;
      if not found then
        insert into booking_offers (booking_id, interpreter_id, status, sent_at, expires_at, alerted_at, reasons) values (b.id, pro, 'sent', now(), s, now(), array['Asked again after the time changed']);
      end if;
      asked := array_append(asked, private.person_name(pro));
    end loop;
    update bookings set start_date = nb.start_date, start_time = nb.start_time, duration_minutes = nb.duration_minutes, rate_version_id = ver, status = 'offered',
      interpreter_id = null, interpreter_name = null, interpreter_email = null, coworker_id = null, coworker_name = null where id = b.id returning * into nb;
  end if;
  -- offers nobody has answered go out again, so nobody accepts the old time from an old email
  for o in select * from booking_offers where booking_id = b.id and status = 'sent' and interpreter_id <> all (pros) loop
    delete from booking_offers where id = o.id;
    begin
      insert into booking_offers (booking_id, interpreter_id, score, reasons, expires_at) values (b.id, o.interpreter_id, o.score, o.reasons, s);
      resent := resent + 1;
    exception when others then dropped := array_append(dropped, private.person_name(o.interpreter_id)); -- e.g. now below the target margin
    end;
  end loop;
  if nb.status = 'offered' and not exists (select 1 from booking_offers where booking_id = b.id and status = 'sent') then
    update bookings set status = 'requested' where id = b.id returning * into nb; end if;
  -- a booking that stays confirmed gets its messages from the bookings trigger
  if not (b.status = 'confirmed' and nb.status = 'confirmed') and coalesce((select value->>'mode' from app_settings where key = 'messages'), 'test') <> 'off' then
    for r in select * from private.booking_recipients(b) loop
      perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'amended', now(), null, jsonb_build_object('changes', changes, 'reconfirm', cardinality(asked) > 0, 'staff', true));
    end loop;
  end if;
  perform private.log_booking(b.id, 'time_changed', null, p->>'note', jsonb_build_object(
    'from', concat_ws(' ', to_char(b.start_date, 'FMDD Mon'), b.start_time || ',', b.duration_minutes || ' min'), 'to', concat_ws(' ', to_char(nb.start_date, 'FMDD Mon'), nb.start_time || ',', nb.duration_minutes || ' min'), 'asked', asked));
  return jsonb_build_object('status', nb.status, 'asked', asked, 'resent', resent, 'dropped', dropped, 'needs_two', nb.interpreters_needed < private.people_needed(nb.duration_minutes, nb.support_type));
end $$;

revoke all on function public.staff_set_price(uuid, jsonb), public.staff_change_worked(uuid, jsonb), public.staff_change_time(uuid, jsonb) from public, anon;
grant execute on function public.staff_set_price(uuid, jsonb), public.staff_change_worked(uuid, jsonb), public.staff_change_time(uuid, jsonb) to authenticated;
notify pgrst, 'reload schema';
