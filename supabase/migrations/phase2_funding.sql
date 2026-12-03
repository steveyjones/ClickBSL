-- Funding: future bookings reserve funding; renewal reminders at configurable intervals
alter table public.funding_accounts add column if not exists amount_reserved numeric not null default 0,
  add column if not exists minutes_reserved int not null default 0,
  add column if not exists reminders_sent jsonb not null default '{}',
  add column if not exists renewal_reminder_days int;
insert into app_settings(key, value) values ('funding_rules', '{"reminder_days":[90,60,30],"block_over_reservation":true}') on conflict (key) do nothing;

-- the funding a booking will draw on (same order as approval uses)
create or replace function private.booking_funding(b bookings) returns uuid language sql stable security definer set search_path = public as $$
  select coalesce(b.funding_id,
    (select id from funding_accounts where b.client_id is not null and holder_id = b.client_id and status in ('active','low') and b.service = any(services_allowed)
       and (start_date is null or start_date <= b.start_date) and (end_date is null or end_date >= b.start_date) order by end_date desc nulls last limit 1),
    (select id from funding_accounts where b.organisation_id is not null and organisation_id = b.organisation_id and status in ('active','low') order by end_date desc nulls last limit 1)) $$;

-- estimated charge for a booking before it happens (customer card, booked duration)
create or replace function private.booking_charge_estimate(b bookings) returns numeric language sql stable security definer set search_path = public as $$
  select coalesce((private.price_session(private.customer_prices(b), b.support_type::text, b.service::text, b.appointment_type::text,
    coalesce(b.duration_minutes, 60), b.starts_at, b.created_at, coalesce(b.interpreters_needed, 1) > 1)->>'amount')::numeric, 0)
    * greatest(coalesce(b.interpreters_needed, 1), 1) $$;

create or replace function private.recalc_reservation(p_fund uuid) returns void language plpgsql security definer set search_path = public as $$
declare amt numeric := 0; mins int := 0; b bookings;
begin
  if p_fund is null then return; end if;
  for b in select * from bookings where status in ('requested','offered','confirmed') and start_date >= current_date loop
    if private.booking_funding(b) = p_fund then
      amt := amt + private.booking_charge_estimate(b);
      mins := mins + coalesce(b.duration_minutes, 0) * greatest(coalesce(b.interpreters_needed, 1), 1);
    end if;
  end loop;
  update funding_accounts set amount_reserved = round(amt, 2), minutes_reserved = mins where id = p_fund
    and (amount_reserved is distinct from round(amt, 2) or minutes_reserved is distinct from mins);
end $$;

-- clients and org bookers can't book past their available funding (staff can, and see a warning)
create or replace function private.booking_funding_check() returns trigger language plpgsql security definer set search_path = public as $$
declare f funding_accounts; est numeric; rules jsonb;
begin
  if tg_op = 'INSERT' and auth.role() = 'authenticated' and not private.is_staff() then
    select value into rules from app_settings where key = 'funding_rules';
    if coalesce((rules->>'block_over_reservation')::boolean, true) then
      select * into f from funding_accounts where id = private.booking_funding(new);
      if found then
        est := private.booking_charge_estimate(new);
        if f.award_amount is not null and f.amount_remaining is not null and est > f.amount_remaining - f.amount_reserved then
          raise exception 'This booking (about £%) is more than your funding has left after your other bookings (£%). Please contact ClickBSL to arrange it.',
            round(est, 2), greatest(round(f.amount_remaining - f.amount_reserved, 2), 0);
        end if;
        if f.minutes_allowance is not null and f.minutes_remaining is not null and coalesce(new.duration_minutes, 0) > f.minutes_remaining - f.minutes_reserved then
          raise exception 'This booking (% minutes) is more than your minutes left after your other bookings (% minutes). Please contact ClickBSL.',
            coalesce(new.duration_minutes, 0), greatest(f.minutes_remaining - f.minutes_reserved, 0);
        end if;
      end if;
    end if;
  end if;
  return new;
end $$;
create trigger t_bookings_funding_check before insert on public.bookings for each row execute function private.booking_funding_check();

create or replace function private.booking_reserve_after() returns trigger language plpgsql security definer set search_path = public as $$
begin
  perform private.recalc_reservation(private.booking_funding(new));
  if tg_op = 'UPDATE' then
    if private.booking_funding(old) is distinct from private.booking_funding(new) then perform private.recalc_reservation(private.booking_funding(old)); end if;
  end if;
  return null;
end $$;
create trigger t_bookings_reserve after insert or update of status, funding_id, duration_minutes, start_date, service, interpreters_needed, client_id, organisation_id on public.bookings
  for each row execute function private.booking_reserve_after();

-- nightly: refresh every reservation (dates move on) and flag renewal reminders
create or replace function private.funding_daily() returns jsonb language plpgsql security definer set search_path = public as $$
declare f funding_accounts; days int[]; d int; due jsonb := '[]'; left_days int;
begin
  for f in select * from funding_accounts where status in ('active','low','exhausted') loop perform private.recalc_reservation(f.id); end loop;
  select array(select x::int from jsonb_array_elements_text(coalesce(value->'reminder_days', '[90,60,30]')) x order by 1) into days from app_settings where key = 'funding_rules';
  days := coalesce(days, array[30,60,90]);
  for f in select * from funding_accounts where status in ('active','low') and end_date is not null and end_date >= current_date loop
    left_days := f.end_date - current_date;
    -- the most urgent threshold reached that hasn't been sent; larger ones are marked sent too
    foreach d in array days loop
      if left_days <= d then
        if not (f.reminders_sent ? d::text) then
          update funding_accounts set renewal_reminder_days = d,
            reminders_sent = reminders_sent || (select jsonb_object_agg(x::text, now()) from unnest(days) x where x >= d)
          where id = f.id;
          due := due || jsonb_build_object('reference', f.reference, 'days', d, 'end_date', f.end_date);
        end if;
        exit;
      end if;
    end loop;
  end loop;
  return due;
end $$;
select cron.schedule('funding-daily', '23 6 * * *', $$select private.funding_daily()$$);

-- first fill
do $$ declare f record; begin for f in select id from funding_accounts loop perform private.recalc_reservation(f.id); end loop; end $$;
