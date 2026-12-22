-- approve_timesheet: employed professionals get no payout line (internal cost recorded on the booking instead)
CREATE OR REPLACE FUNCTION public.approve_timesheet(p_booking uuid, p_minutes integer DEFAULT NULL::integer)
 RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public'
AS $function$
declare b bookings; rc jsonb; t timesheets; qt jsonb; fid uuid; fref text; n int := 0; need_conf boolean; hrs int; tot_c numeric := 0; tot_p numeric := 0; tot_m numeric := 0; tot_i numeric := 0; worked int := 0;
begin
  if not private.is_staff() then raise exception 'staff only'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'booking not found'; end if;
  if b.status <> 'timesheet_in' then raise exception 'this booking has no timesheet waiting'; end if;
  select value into rc from app_settings where key = 'rate_card';
  need_conf := coalesce((rc->>'client_confirmation_required')::boolean, false);
  hrs := coalesce((rc->>'auto_confirm_hours')::int, 48);
  if not exists (select 1 from timesheets where booking_id = b.id) then
    insert into timesheets (booking_id, interpreter_id, worked_minutes, status) values (b.id, b.interpreter_id, coalesce(p_minutes, b.actual_minutes, b.duration_minutes), 'confirmed');
  end if;
  if p_minutes is not null then update timesheets set worked_minutes = p_minutes where booking_id = b.id and status in ('submitted','confirmed','disputed') and interpreter_id = b.interpreter_id; end if;
  fid := b.funding_id;
  if fid is null and b.client_id is not null then
    select id into fid from funding_accounts where holder_id = b.client_id and status in ('active','low') and b.service = any(services_allowed)
      and (start_date is null or start_date <= b.start_date) and (end_date is null or end_date >= b.start_date) order by end_date desc nulls last limit 1;
  end if;
  if fid is null and b.organisation_id is not null then
    select id into fid from funding_accounts where organisation_id = b.organisation_id and status in ('active','low') order by end_date desc nulls last limit 1;
  end if;
  if fid is not null and b.funding_id is null then update bookings set funding_id = fid where id = b.id; b.funding_id := fid; end if;
  select reference into fref from funding_accounts where id = fid;
  for t in select * from timesheets where booking_id = b.id and status in ('submitted','confirmed','disputed') order by submitted_at loop
    if t.status = 'disputed' then raise exception 'the client has queried this session: resolve it before approving'; end if;
    if need_conf and t.status = 'submitted' and t.submitted_at > now() - make_interval(hours => hrs) then raise exception 'waiting for the client to confirm (auto-confirms % hours after sending)', hrs; end if;
    n := n + 1;
    qt := private.quote_timesheet(t.id);
    if not exists (select 1 from ledger_entries where booking_id = b.id and reference = 'LE-' || b.reference || '-C' || n and status <> 'void') then
      insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description)
      values ('LE-' || b.reference || '-C' || n, 'charge', 'debit', (qt->>'charge')::numeric, (qt->>'billable')::int, coalesce(b.start_date, current_date), 'posted', b.id, fid, b.reference, fref,
        'Charge: ' || (qt->>'billable') || ' min' || coalesce(' (' || nullif(qt->>'client_unit', 'hourly') || ')', '') || coalesce(', ' || (qt->>'client_premium'), '')
        || case when (qt->>'client_mileage')::numeric > 0 then ', mileage' else '' end || case when (qt->>'client_expenses')::numeric > 0 then ', expenses' else '' end);
    end if;
    if (qt->>'payout')::numeric > 0 and not exists (select 1 from ledger_entries where booking_id = b.id and reference = 'LE-' || b.reference || '-P' || n and status <> 'void') then
      insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description, person_id)
      values ('LE-' || b.reference || '-P' || n, 'interpreter_payout', 'credit', (qt->>'payout')::numeric, (qt->>'billable')::int, coalesce(b.start_date, current_date), 'pending', b.id, null, b.reference, null,
        'Pay to ' || coalesce((select trim(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) from people where id = t.interpreter_id), 'interpreter'), t.interpreter_id);
    end if;
    update timesheets set status = 'approved', quote = qt, decided_at = now(), decided_by = (private.me()).id where id = t.id;
    tot_c := tot_c + (qt->>'charge')::numeric; tot_p := tot_p + (qt->>'payout')::numeric; tot_i := tot_i + coalesce((qt->>'internal_cost')::numeric, 0);
    tot_m := tot_m + t.miles; worked := greatest(worked, t.worked_minutes);
  end loop;
  if n = 0 then raise exception 'no timesheet to approve'; end if;
  update bookings set status = 'completed', actual_minutes = worked, charge_total = tot_c, interpreter_fee = tot_p, internal_cost = nullif(tot_i, 0), travel_miles = tot_m where id = b.id;
  return 'approved';
end $function$;
