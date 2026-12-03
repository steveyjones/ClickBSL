-- Late cancellations: charge the customer and pay the professional per their rate cards.
-- Applies whoever cancels (client, organisation, staff), only when an interpreter was confirmed
-- and the start was within the customer card's late_cancel_hours of the cancellation.
create or replace function private.on_booking_cancelled() returns trigger
language plpgsql security definer set search_path = public as $$
declare cp jsonb; hrs int; share numeric; is_late boolean; chg numeric := 0; pay numeric := 0; fid uuid; fref text;
        who uuid; pp jsonb; p numeric; n int := 0;
begin
  cp := private.customer_prices(new);
  hrs := coalesce((cp->>'late_cancel_hours')::int, 48);
  share := greatest(0, least(1, coalesce((cp->>'late_cancel_share')::numeric, 1)));
  is_late := old.interpreter_id is not null and old.status = 'confirmed'
             and new.starts_at is not null and new.starts_at > coalesce(new.cancelled_at, now()) - interval '1 hour'
             and new.starts_at < coalesce(new.cancelled_at, now()) + make_interval(hours => hrs);
  if is_late and share > 0 then
    chg := round(private.booking_charge_estimate(new) * share, 2);
    fid := coalesce(new.funding_id, private.booking_funding(new));
    select reference into fref from funding_accounts where id = fid;
    if chg > 0 and not exists (select 1 from ledger_entries where booking_id = new.id and reference = 'LE-' || new.reference || '-LC' and status <> 'void') then
      insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description, created_by)
      values ('LE-' || new.reference || '-LC', 'charge', 'debit', chg, coalesce(new.duration_minutes, 0), coalesce(new.start_date, current_date), 'posted', new.id, fid, new.reference, fref,
        'Late cancellation (' || hrs || 'h notice' || case when share < 1 then ', ' || round(share * 100) || '%' else '' end || ')', (private.me()).id);
    end if;
    foreach who in array array_remove(array[old.interpreter_id, old.coworker_id], null) loop
      n := n + 1;
      pp := private.pay_prices(who, new.start_date);
      if coalesce((pp->>'_employed')::boolean, false) then continue; end if;
      p := round(coalesce((private.price_session(pp, new.support_type::text, new.service::text, new.appointment_type::text, coalesce(new.duration_minutes, 60), new.starts_at, null, false)->>'amount')::numeric, 0)
           * greatest(0, least(1, coalesce((pp->>'cancel_share')::numeric, 1))), 2);
      if p > 0 and not exists (select 1 from ledger_entries where booking_id = new.id and reference = 'LE-' || new.reference || '-LCP' || n and status <> 'void') then
        insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, booking_reference, description, person_id, created_by)
        values ('LE-' || new.reference || '-LCP' || n, 'interpreter_payout', 'credit', p, coalesce(new.duration_minutes, 0), coalesce(new.start_date, current_date), 'pending', new.id, new.reference,
          'Late cancellation pay to ' || coalesce((select trim(coalesce(first_name,'') || ' ' || coalesce(last_name,'')) from people where id = who), 'interpreter'), who, (private.me()).id);
        pay := pay + p;
      end if;
    end loop;
  end if;
  update bookings set charge_total = chg, interpreter_fee = nullif(pay, 0) where id = new.id;
  return null;
end $$;

create trigger t_bookings_cancelled after update of status on bookings
  for each row when (new.status = 'cancelled' and old.status is distinct from 'cancelled')
  execute function private.on_booking_cancelled();

create or replace function public.cancel_booking(p_booking uuid, p_reason text)
 returns text language plpgsql security definer set search_path to 'public' as $function$
declare b bookings; c numeric;
begin
  select * into b from bookings where id = p_booking;
  if not found or (b.client_id is distinct from (private.me()).id and b.booker_id is distinct from (private.me()).id
     and not (b.organisation_id is not null and b.organisation_id = private.my_org() and private.is_org_admin())) then raise exception 'booking not found'; end if;
  if b.status in ('cancelled','completed','timesheet_in','invoiced','paid') then raise exception 'booking can no longer be cancelled'; end if;
  update bookings set status = 'cancelled', cancelled_at = now(), cancellation_reason = left(coalesce(p_reason,''), 500) where id = b.id;
  select charge_total into c from bookings where id = b.id;
  return case when coalesce(c, 0) > 0 then 'cancelled_late' else 'cancelled' end;
end $function$;

-- Existing cancelled bookings never charged: clear the leftover estimate so spend figures are right.
update bookings bk set charge_total = 0
 where status = 'cancelled' and coalesce(charge_total, 0) <> 0
   and not exists (select 1 from ledger_entries l where l.booking_id = bk.id and l.entry_type = 'charge' and l.status <> 'void');

-- Applied separately: anonymous visitors can no longer call the phase 2 staff RPCs.
-- revoke execute on function public.approve_margin(uuid, text) from anon, public;
-- revoke execute on function public.booking_estimate(uuid, uuid[]) from anon, public;
