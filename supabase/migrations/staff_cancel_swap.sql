-- Bookings dashboard: staff can cancel a booking (and undo it), take back an offer, and take an interpreter off a booking.
--   staff_cancel_preview(booking)            what a late cancellation would charge and pay, before anything is saved
--   staff_cancel_booking(booking, p)         cancel one session, or it and the rest of its series, with a reason
--   staff_undo_cancel(booking, keep)         put a cancelled booking back, with or without the same interpreter
--   staff_remove_offer(offer)                take back an offer nobody has answered yet
--   staff_reoffer(booking, person)           offer again to someone whose offer was taken back, declined or expired
--   staff_remove_person(booking, person, p)  take an interpreter / CSW / note-taker off a booking so it can be refilled
-- Late cancellations used to charge the client and pay the interpreter whatever the reason. When staff cancel, the reason
-- now sets that (and staff can change it). Cancellations made by clients work exactly as before.

-- Who did what to a booking. Staff only: the free-text note can say things clients and interpreters shouldn't see.
create table if not exists public.booking_log (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  at timestamptz not null default now(),
  by_id uuid references public.people(id) on delete set null,
  by_name text,
  action text not null,
  reason text,
  note text,
  detail jsonb not null default '{}'
);
create index if not exists booking_log_booking on public.booking_log (booking_id, at desc);
alter table public.booking_log enable row level security;
drop policy if exists booking_log_staff_read on public.booking_log;
create policy booking_log_staff_read on public.booking_log for select to authenticated using (private.is_staff());
revoke all on public.booking_log from public, anon, authenticated;
grant select on public.booking_log to authenticated;
grant all on public.booking_log to service_role;

create or replace function private.log_booking(p_booking uuid, p_action text, p_reason text, p_note text, p_detail jsonb default '{}')
returns void language sql security definer set search_path to 'public' as $$
  insert into booking_log (booking_id, by_id, by_name, action, reason, note, detail)
  select p_booking, m.id, nullif(trim(concat_ws(' ', m.first_name, m.last_name)), ''), p_action, p_reason, left(nullif(btrim(p_note), ''), 1000), coalesce(p_detail, '{}')
    from (select (private.me()).*) m $$;

create or replace function private.person_name(p uuid) returns text
language sql stable security definer set search_path to 'public' as $$
  select trim(concat_ws(' ', first_name, last_name)) from people where id = p $$;

-- What cancelling this booking now would charge and pay under the rate cards. p_staff also counts a session that has
-- already started (a client who didn't turn up); clients can't cancel those themselves.
create or replace function private.late_cancel_terms(b public.bookings, p_at timestamptz, p_staff boolean)
returns jsonb language plpgsql stable security definer set search_path to 'public' as $$
declare cp jsonb := private.customer_prices(b); hrs int; share numeric; late boolean; chg numeric := 0; who uuid; pp jsonb; amt numeric; n int := 0; pay jsonb := '[]';
begin
  hrs := coalesce((cp->>'late_cancel_hours')::int, 48);
  share := greatest(0, least(1, coalesce((cp->>'late_cancel_share')::numeric, 1)));
  late := coalesce(b.interpreter_id is not null and (b.status = 'confirmed' or (p_staff and b.status = 'in_progress'))
          and b.starts_at is not null and (p_staff or b.starts_at > p_at - interval '1 hour')
          and b.starts_at < p_at + make_interval(hours => hrs), false);
  if late and share > 0 then
    chg := round(private.booking_charge_estimate(b) * share, 2);
    foreach who in array array_remove(array[b.interpreter_id, b.coworker_id], null) loop
      n := n + 1;
      pp := private.pay_prices(who, b.start_date);
      if coalesce((pp->>'_employed')::boolean, false) then continue; end if;
      amt := round(coalesce((private.price_session(pp, b.support_type::text, b.service::text, b.appointment_type::text, coalesce(b.duration_minutes, 60), b.starts_at, null, false)->>'amount')::numeric, 0)
             * greatest(0, least(1, coalesce((pp->>'cancel_share')::numeric, 1))), 2);
      if amt > 0 then pay := pay || jsonb_build_object('n', n, 'id', who, 'name', coalesce(private.person_name(who), 'interpreter'), 'amount', amt); end if;
    end loop;
  end if;
  return jsonb_build_object('late', late, 'hours', hrs, 'share', share, 'charge', chg, 'pay', pay);
end $$;

-- Same rules and wording as before. staff_cancel_booking sets clickbsl.cancel_* for its own transaction to leave out the
-- charge or someone's pay; nothing sets them when a client cancels, so both are posted.
create or replace function private.on_booking_cancelled() returns trigger
language plpgsql security definer set search_path = public as $$
declare t jsonb; b bookings := new; x jsonb; hrs int; share numeric; chg numeric := 0; pay numeric := 0; fid uuid; fref text; again text;
        staff boolean := coalesce(current_setting('clickbsl.cancel_staff', true), '') = 'on';
        no_charge boolean := coalesce(current_setting('clickbsl.cancel_charge', true), '') = 'off';
        pay_who text := coalesce(nullif(current_setting('clickbsl.cancel_pay', true), ''), 'all');
begin
  b.status := old.status; b.interpreter_id := old.interpreter_id; b.coworker_id := old.coworker_id;
  t := private.late_cancel_terms(b, coalesce(new.cancelled_at, now()), staff);
  hrs := (t->>'hours')::int; share := (t->>'share')::numeric;
  -- cancelled, put back and cancelled again: the first entries stay in the ledger as void, so these need their own reference
  select case when count(*) > 0 then '-' || (count(*) + 1) else '' end into again from ledger_entries where booking_id = new.id and status = 'void' and reference like 'LE-' || new.reference || '-LC%';
  if not no_charge and (t->>'charge')::numeric > 0 then
    chg := (t->>'charge')::numeric;
    fid := coalesce(new.funding_id, private.booking_funding(new));
    select reference into fref from funding_accounts where id = fid;
    if not exists (select 1 from ledger_entries where booking_id = new.id and entry_type = 'charge' and reference like 'LE-' || new.reference || '-LC%' and status <> 'void') then
      insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description, created_by)
      values ('LE-' || new.reference || '-LC' || again, 'charge', 'debit', chg, coalesce(new.duration_minutes, 0), coalesce(new.start_date, current_date), 'posted', new.id, fid, new.reference, fref,
        'Late cancellation (' || hrs || 'h notice' || case when share < 1 then ', ' || round(share * 100) || '%' else '' end || ')', (private.me()).id);
    end if;
  end if;
  for x in select * from jsonb_array_elements(t->'pay') loop
    continue when pay_who <> 'all' and not (x->>'id' = any(string_to_array(pay_who, ',')));
    if not exists (select 1 from ledger_entries where booking_id = new.id and person_id = (x->>'id')::uuid and reference like 'LE-' || new.reference || '-LCP%' and status <> 'void') then
      insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, booking_reference, description, person_id, created_by)
      values ('LE-' || new.reference || '-LCP' || (x->>'n') || again, 'interpreter_payout', 'credit', (x->>'amount')::numeric, coalesce(new.duration_minutes, 0), coalesce(new.start_date, current_date), 'pending', new.id, new.reference,
        'Late cancellation pay to ' || (x->>'name'), (x->>'id')::uuid, (private.me()).id);
      pay := pay + (x->>'amount')::numeric;
    end if;
  end loop;
  update bookings set charge_total = chg, interpreter_fee = nullif(pay, 0) where id = new.id;
  return null;
end $$;

create or replace function public.staff_cancel_preview(p_booking uuid)
returns jsonb language plpgsql stable security definer set search_path to 'public' as $$
declare b bookings;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  select * into b from bookings where id = p_booking;
  if not found then raise exception 'booking not found'; end if;
  return private.late_cancel_terms(b, now(), true);
end $$;

-- p: reason  client | no_cover | office
--    note    for the team only
--    scope   one (default) | rest (this session and every later one in its series)
--    charge  true / false: post a late-cancellation charge if one is due
--    pay     true / false, or a list of people ids: who gets late-cancellation pay if it is due
-- Left out, charge and pay follow the reason: client = both, no_cover = neither, office = pay only.
create or replace function public.staff_cancel_booking(p_booking uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare b bookings; why text := p->>'reason'; txt text; chg boolean; pay text; res jsonb; past boolean; ids uuid[]; x uuid;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'booking not found'; end if;
  if b.status = 'cancelled' then raise exception 'This booking is already cancelled'; end if;
  if b.status in ('timesheet_in', 'completed', 'invoiced', 'paid') then
    raise exception 'This session has a timesheet, so it can''t be cancelled. Send the timesheet back first, or ask finance for a credit if it has been approved.'; end if;
  txt := case why when 'client' then 'Cancelled by the client' when 'no_cover' then 'We couldn''t cover this booking' when 'office' then 'Cancelled by the bookings team' end;
  if txt is null then raise exception 'Choose why it is being cancelled'; end if;
  chg := coalesce((p->>'charge')::boolean, why = 'client');
  pay := case coalesce(jsonb_typeof(p->'pay'), 'null')
           when 'array' then coalesce(nullif((select string_agg(v, ',') from jsonb_array_elements_text(p->'pay') v), ''), 'none')
           when 'boolean' then case when (p->>'pay')::boolean then 'all' else 'none' end
           else case when why = 'no_cover' then 'none' else 'all' end end;
  past := b.starts_at is not null and b.starts_at <= now();
  perform set_config('clickbsl.cancel_staff', 'on', true), set_config('clickbsl.cancel_charge', case when chg then 'on' else 'off' end, true), set_config('clickbsl.cancel_pay', pay, true);
  if p->>'scope' = 'rest' and b.series_id is not null then
    select array_agg(id) into ids from bookings where series_id = b.series_id and series_index >= coalesce(b.series_index, 1)
       and status not in ('cancelled', 'in_progress', 'completed', 'timesheet_in', 'invoiced', 'paid');
    res := public.cancel_series(b.id, txt);
  else
    ids := array[b.id];
    update bookings set status = 'cancelled', cancelled_at = now(), cancellation_reason = txt where id = b.id;
    res := jsonb_build_object('cancelled', 1);
  end if;
  perform set_config('clickbsl.cancel_staff', '', true), set_config('clickbsl.cancel_charge', '', true), set_config('clickbsl.cancel_pay', '', true);
  update booking_offers set status = 'withdrawn' where booking_id = any(ids) and status = 'sent';
  -- a session that has already happened (the client didn't turn up): nobody needs telling it is cancelled
  if past then update messages set status = 'cancelled', error = 'Session already past' where booking_id = b.id and kind = 'cancelled' and status = 'scheduled'; end if;
  foreach x in array coalesce(ids, '{}') loop
    perform private.log_booking(x, 'cancelled', why, p->>'note', (select jsonb_build_object('charge', coalesce(charge_total, 0), 'pay', coalesce(interpreter_fee, 0), 'series', coalesce(p->>'scope', 'one') = 'rest') from bookings where id = x));
  end loop;
  return res || (select jsonb_build_object('charge', coalesce(sum(charge_total), 0), 'pay', coalesce(sum(interpreter_fee), 0)) from bookings where id = any(ids));
end $$;

-- p_keep: true = the same interpreter is still doing it (they are told it is back on); false = back to the unfilled queue.
create or replace function public.staff_undo_cancel(p_booking uuid, p_keep boolean)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare b bookings; ob bookings; pro uuid; why text; clash text; s timestamptz; e timestamptz; past boolean; full_team boolean; r record;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'booking not found'; end if;
  if b.status <> 'cancelled' then raise exception 'This booking isn''t cancelled'; end if;
  ob := b;
  past := b.starts_at is not null and b.starts_at <= now();
  if past and not (p_keep and b.interpreter_id is not null) then raise exception 'This session''s time has passed, so it can only be put back with the interpreter who did it'; end if;
  if exists (select 1 from ledger_entries where booking_id = b.id and reference like 'LE-' || b.reference || '-LC%' and status <> 'void'
             and (invoice_id is not null or pay_statement_id is not null or status in ('invoiced', 'paid'))) then
    raise exception 'The late-cancellation charge or pay is already on an invoice or pay run. Ask finance to correct that first.'; end if;
  s := b.starts_at; e := b.starts_at + make_interval(mins => coalesce(b.duration_minutes, 60));
  if p_keep and b.interpreter_id is not null then
    foreach pro in array array_remove(array[b.interpreter_id, b.coworker_id], null) loop
      why := private.compliance_block(pro, b.start_date, b.support_type);
      if why is null and s is not null then
        select reference into clash from bookings x where x.id <> b.id and pro in (x.interpreter_id, x.coworker_id) and x.status <> 'cancelled'
          and x.starts_at < e and x.starts_at + make_interval(mins => coalesce(x.duration_minutes, 60)) > s limit 1;
        if clash is not null then why := 'already booked then (' || clash || ')';
        elsif exists (select 1 from availability a where a.interpreter_id = pro and a.kind = 'unavailable' and a.starts_at < e and a.ends_at > s) then why := 'marked as unavailable then'; end if;
      end if;
      if why is not null then raise exception '% can''t do it any more: %. Put it back without them instead.', private.person_name(pro), why; end if;
    end loop;
  end if;
  update ledger_entries set status = 'void' where booking_id = b.id and reference like 'LE-' || b.reference || '-LC%' and status <> 'void';
  if p_keep and b.interpreter_id is not null then
    full_team := b.interpreters_needed <= 1 or b.coworker_id is not null;
    update bookings set status = case when full_team then 'confirmed' else 'requested' end::booking_status, cancelled_at = null, cancellation_reason = null, charge_total = null, interpreter_fee = null
     where id = b.id returning * into b;
  else
    update booking_offers set status = 'withdrawn' where booking_id = b.id and status in ('sent', 'accepted');
    update bookings set status = 'requested', cancelled_at = null, cancellation_reason = null, charge_total = null, interpreter_fee = null,
           interpreter_id = null, interpreter_name = null, interpreter_email = null, coworker_id = null, coworker_name = null
     where id = b.id returning * into b;
  end if;
  if past then update messages set status = 'cancelled', error = 'Session already past' where booking_id = b.id and status = 'scheduled';
  elsif coalesce((select value->>'mode' from app_settings where key = 'messages'), 'test') <> 'off' then
    -- a cancellation message that hasn't gone yet doesn't need to
    update messages set status = 'cancelled', error = 'Booking put back' where booking_id = b.id and kind = 'cancelled' and status = 'scheduled';
    for r in select * from private.booking_recipients(b) loop
      if r.role in ('interpreter', 'coworker') then
        perform private.queue_message(b, r.role, r.person_id, r.name, r.email, r.phone, 'confirmed', now(), null, jsonb_build_object('reinstated', true));
      elsif b.status <> 'confirmed' then
        perform private.queue_message(b, r.role, r.person_id, r.name, r.email, r.phone, 'requested', now(), null, jsonb_build_object('reinstated', true));
      end if;
    end loop;
  end if;
  perform private.log_booking(b.id, 'restored', null, null, jsonb_build_object('kept', p_keep and ob.interpreter_id is not null, 'people', array_remove(array[ob.interpreter_name, ob.coworker_name], null)));
  return jsonb_build_object('status', b.status, 'reference', b.reference);
end $$;

create or replace function public.staff_remove_offer(p_offer uuid)
returns text language plpgsql security definer set search_path to 'public' as $$
declare o booking_offers; nm text;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  select * into o from booking_offers where id = p_offer for update;
  if not found then raise exception 'offer not found'; end if;
  nm := private.person_name(o.interpreter_id);
  if o.status = 'accepted' then raise exception '% has just accepted this job. Use Take off this booking instead.', nm; end if;
  if o.status <> 'sent' then raise exception 'This offer is already %', o.status; end if;
  update booking_offers set status = 'withdrawn' where id = o.id;
  update bookings set status = 'requested' where id = o.booking_id and status = 'offered' and interpreter_id is null
     and not exists (select 1 from booking_offers x where x.booking_id = o.booking_id and x.status = 'sent');
  perform private.log_booking(o.booking_id, 'offer_removed', null, null, jsonb_build_object('person', nm));
  return nm;
end $$;

-- One offer row per person per booking, and the offer email goes when a row is added, so the old row is replaced.
create or replace function public.staff_reoffer(p_booking uuid, p_person uuid)
returns text language plpgsql security definer set search_path to 'public' as $$
declare b bookings; o booking_offers; nm text := private.person_name(p_person);
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'booking not found'; end if;
  if b.status not in ('requested', 'offered', 'unfilled') then raise exception 'This booking isn''t open for offers'; end if;
  if p_person in (b.interpreter_id, b.coworker_id) then raise exception 'They are already on this booking'; end if;
  select * into o from booking_offers where booking_id = b.id and interpreter_id = p_person for update;
  if o.status = 'sent' then raise exception '% already has this offer', nm; end if;
  delete from booking_offers where id = o.id;
  insert into booking_offers (booking_id, interpreter_id, score, reasons, expires_at) values (b.id, p_person, o.score, o.reasons, b.starts_at);
  update bookings set status = 'offered' where id = b.id and status in ('requested', 'unfilled');
  perform private.log_booking(b.id, 'offered_again', null, null, jsonb_build_object('person', nm, 'before', o.status));
  return nm;
end $$;

-- p: reason  pulled_out | swapped ;  note (team only) ;  pay = true to pay them as a late cancellation ;  tell_client
create or replace function public.staff_remove_person(p_booking uuid, p_person uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare b bookings; nb bookings; terms jsonb; amt numeric := 0; nm text := private.person_name(p_person); why text := p->>'reason'; r record; mode text; n int;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'booking not found'; end if;
  if p_person is null or not coalesce(p_person in (b.interpreter_id, b.coworker_id), false) then raise exception 'They aren''t on this booking'; end if;
  if b.status not in ('requested', 'offered', 'unfilled', 'confirmed') then raise exception 'This booking is %, so the interpreter can''t be changed', replace(b.status::text, '_', ' '); end if;
  if b.starts_at is not null and b.starts_at + make_interval(mins => coalesce(b.duration_minutes, 60)) <= now() then raise exception 'This session has already happened, so the interpreter can''t be changed'; end if;
  if why is null or why not in ('pulled_out', 'swapped') then raise exception 'Choose why they are coming off'; end if;
  if coalesce((p->>'pay')::boolean, false) then
    terms := private.late_cancel_terms(b, now(), true);
    select coalesce((x->>'amount')::numeric, 0) into amt from jsonb_array_elements(terms->'pay') x where x->>'id' = p_person::text;
    amt := coalesce(amt, 0);
    if amt > 0 then
      select count(*) + 1 into n from ledger_entries where booking_id = b.id and reference like 'LE-' || b.reference || '-RP%';
      insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, booking_reference, description, person_id, created_by)
      values ('LE-' || b.reference || '-RP' || n, 'interpreter_payout', 'credit', amt, coalesce(b.duration_minutes, 0), coalesce(b.start_date, current_date), 'pending', b.id, b.reference,
        'Short-notice pay to ' || nm || ' (taken off the booking)', p_person, (private.me()).id);
    end if;
  end if;
  update booking_offers set status = 'withdrawn' where booking_id = b.id and interpreter_id = p_person;
  -- if the lead comes off a two-person job, the co-worker becomes the lead, so the open place is always the second one
  update bookings set
      interpreter_id = case when b.interpreter_id = p_person then b.coworker_id else b.interpreter_id end,
      coworker_id = null, coworker_name = null,
      status = case when exists (select 1 from booking_offers x where x.booking_id = b.id and x.status = 'sent') then 'offered' else 'requested' end::booking_status
   where id = b.id returning * into nb;
  update bookings set interpreter_name = private.person_name(nb.interpreter_id), interpreter_email = (select email from people where id = nb.interpreter_id) where id = b.id returning * into nb;
  perform private.plan_reminders(nb); -- not confirmed any more, so this stops everyone's reminders
  select value->>'mode' into mode from app_settings where key = 'messages';
  if coalesce(mode, 'test') <> 'off' then
    -- a confirmation that hasn't gone out yet would name the wrong person
    update messages set status = 'cancelled', error = 'Taken off the booking' where booking_id = b.id and person_id = p_person and status = 'scheduled';
    for r in select * from private.booking_recipients(b) loop
      if r.person_id = p_person then
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'cancelled', now(), null, jsonb_build_object('removed', true, 'pulled_out', why = 'pulled_out'));
      elsif r.role in ('client', 'booker') and coalesce((p->>'tell_client')::boolean, false) then
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'amended', now(), null, jsonb_build_object('changes', array['professional'], 'finding', true));
      end if;
    end loop;
  end if;
  perform private.log_booking(b.id, 'person_removed', why, p->>'note', jsonb_build_object('person', nm, 'pay', amt));
  return jsonb_build_object('name', nm, 'pay', amt, 'status', nb.status);
end $$;

-- Assign now: someone whose earlier offer was taken back, declined or expired can be booked (one offer row per person).
do $$
declare d text := pg_get_functiondef('public.staff_assign(uuid, uuid, text)'::regprocedure); a text := 'and interpreter_id = p_person and status = ''sent'';'; n int;
begin
  n := (length(d) - length(replace(d, a, ''))) / length(a);
  if n = 0 and position('and interpreter_id = p_person;' in d) > 0 then return; end if; -- already applied
  if n <> 1 then raise exception 'staff_assign: expected 1 match, found %', n; end if;
  execute replace(d, a, 'and interpreter_id = p_person;');
end $$;

revoke all on function private.log_booking(uuid, text, text, text, jsonb), private.person_name(uuid), private.late_cancel_terms(public.bookings, timestamptz, boolean) from public, anon, authenticated;
revoke all on function public.staff_cancel_preview(uuid), public.staff_cancel_booking(uuid, jsonb), public.staff_undo_cancel(uuid, boolean), public.staff_remove_offer(uuid),
  public.staff_reoffer(uuid, uuid), public.staff_remove_person(uuid, uuid, jsonb) from public, anon;
grant execute on function public.staff_cancel_preview(uuid), public.staff_cancel_booking(uuid, jsonb), public.staff_undo_cancel(uuid, boolean), public.staff_remove_offer(uuid),
  public.staff_reoffer(uuid, uuid), public.staff_remove_person(uuid, uuid, jsonb) to authenticated;
notify pgrst, 'reload schema';
