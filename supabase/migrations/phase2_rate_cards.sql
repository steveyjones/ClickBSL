create table if not exists public.rate_cards (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('customer','professional')),
  category text,
  status text not null default 'draft' check (status in ('draft','active','archived')),
  is_standard boolean not null default false,
  default_for text[] not null default '{}',   -- booking funding types this card applies to by default (customer cards)
  notes text,
  created_by uuid, created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create unique index if not exists rate_cards_one_standard on public.rate_cards (kind) where is_standard;
create table if not exists public.rate_card_versions (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references public.rate_cards(id) on delete cascade,
  effective_from date not null,
  prices jsonb not null,
  note text,
  created_by uuid, created_at timestamptz not null default now()
);
create index if not exists rate_card_versions_card on public.rate_card_versions (card_id, effective_from desc, created_at desc);

alter table public.people add column if not exists rate_card_id uuid references public.rate_cards(id),
  add column if not exists pay_card_id uuid references public.rate_cards(id),
  add column if not exists pay_overrides jsonb not null default '{}',
  add column if not exists employment text not null default 'freelance' check (employment in ('freelance','employed'));
alter table public.organisations add column if not exists rate_card_id uuid references public.rate_cards(id);
alter table public.funding_accounts add column if not exists rate_card_id uuid references public.rate_cards(id);
alter table public.bookings add column if not exists rate_card_id uuid references public.rate_cards(id),
  add column if not exists rate_version_id uuid references public.rate_card_versions(id),
  add column if not exists internal_cost numeric;

alter table public.rate_cards enable row level security;
alter table public.rate_card_versions enable row level security;
create policy rc_staff_read on public.rate_cards for select to authenticated using (private.is_staff());
create policy rc_fin_write on public.rate_cards for all to authenticated using (private.is_finance()) with check (private.is_finance());
create policy rcv_staff_read on public.rate_card_versions for select to authenticated using (private.is_staff());
create policy rcv_fin_insert on public.rate_card_versions for insert to authenticated with check (private.is_finance());
create policy rcv_fin_delete on public.rate_card_versions for delete to authenticated using (private.is_finance() and effective_from > current_date);
grant select, insert, update on public.rate_cards to authenticated;
grant select, insert, delete on public.rate_card_versions to authenticated;
revoke truncate, trigger, references on public.rate_cards, public.rate_card_versions from anon, authenticated;

-- audit: card edits and new price versions go into settings_history
create or replace function private.rate_card_log() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'rate_cards' then
    insert into settings_history(key, old_value, new_value, changed_by)
    values ('rate_card:' || coalesce(new.name, old.name), case when tg_op = 'UPDATE' then to_jsonb(old) - 'updated_at' end, to_jsonb(new) - 'updated_at', (private.me()).id);
    new.updated_at := now();
  else
    insert into settings_history(key, old_value, new_value, changed_by)
    values ('rate_card:' || (select name from rate_cards where id = new.card_id),
            (select prices from rate_card_versions where card_id = new.card_id and id <> new.id order by effective_from desc, created_at desc limit 1),
            new.prices || jsonb_build_object('effective_from', new.effective_from), (private.me()).id);
    new.created_by := coalesce(new.created_by, (private.me()).id);
  end if;
  return new;
end $$;
create trigger t_rate_cards_log before insert or update on public.rate_cards for each row execute function private.rate_card_log();
create trigger t_rate_card_versions_log before insert on public.rate_card_versions for each row execute function private.rate_card_log();

-- people: only finance can change who is on which card
create or replace function private.people_guard() returns trigger language plpgsql set search_path to 'public' as $function$
begin
  if coalesce(current_setting('app.bypass_people_guard', true), '') = 'on' then return new; end if;
  if auth.role() is distinct from 'authenticated' then return new; end if;
  if not private.is_staff() and
     (new.roles is distinct from old.roles or new.auth_user_id is distinct from old.auth_user_id or new.email is distinct from old.email
      or new.ghl_contact_id is distinct from old.ghl_contact_id or new.organisation_id is distinct from old.organisation_id or new.org_admin is distinct from old.org_admin
      or new.nrcpd_number is distinct from old.nrcpd_number or new.nrcpd_expiry is distinct from old.nrcpd_expiry
      or new.dbs_expiry is distinct from old.dbs_expiry or new.insurance_expiry is distinct from old.insurance_expiry
      or new.hourly_rate is distinct from old.hourly_rate or new.vat_number is distinct from old.vat_number
      or new.self_bill_agreed_at is distinct from old.self_bill_agreed_at) then
    raise exception 'not allowed';
  end if;
  if not private.is_finance() and (new.rate_card_id is distinct from old.rate_card_id or new.pay_card_id is distinct from old.pay_card_id
      or new.pay_overrides is distinct from old.pay_overrides or new.employment is distinct from old.employment) then
    raise exception 'Only finance can change rate cards and pay profiles';
  end if;
  return new;
end $function$;

-- ---------- pricing engine ----------
-- price version in force for a card on a date
create or replace function private.card_version(p_card uuid, p_on date) returns rate_card_versions language sql stable security definer set search_path = public as $$
  select * from rate_card_versions where card_id = p_card and effective_from <= coalesce(p_on, current_date) order by effective_from desc, created_at desc limit 1 $$;

-- customer card for a booking: locked card, else funding → organisation → client → default for the funding type → Standard (active cards only)
create or replace function private.customer_card_for(b bookings) returns uuid language sql stable security definer set search_path = public as $$
  select coalesce(
    b.rate_card_id,
    (select c.id from funding_accounts f join rate_cards c on c.id = f.rate_card_id and c.status = 'active' where f.id = b.funding_id),
    (select c.id from organisations o join rate_cards c on c.id = o.rate_card_id and c.status = 'active' where o.id = b.organisation_id),
    (select c.id from people p join rate_cards c on c.id = p.rate_card_id and c.status = 'active' where p.id = b.client_id),
    (select id from rate_cards where kind = 'customer' and status = 'active' and b.funding_type::text = any(default_for) order by created_at limit 1),
    (select id from rate_cards where kind = 'customer' and is_standard and status = 'active')) $$;

create or replace function private.pay_card_for(p_person uuid) returns uuid language sql stable security definer set search_path = public as $$
  select coalesce(
    (select c.id from people p join rate_cards c on c.id = p.pay_card_id and c.status = 'active' where p.id = p_person),
    (select id from rate_cards where kind = 'professional' and is_standard and status = 'active')) $$;

-- one session priced against a card's prices. Returns billable minutes, unit used, premium and amount (time only).
create or replace function private.price_session(pr jsonb, p_support text, p_service text, p_appt text, p_minutes int,
  p_starts timestamptz, p_created timestamptz, p_coworked boolean)
returns jsonb language plpgsql stable set search_path = public as $$
declare ln jsonb; rnd int; minm int; bm int; amt numeric; unit text; hr numeric; v_half numeric; v_full numeric; ap numeric; pm numeric;
  half_m int; full_m int; ap_m int; day_amt numeric; hr_amt numeric; prem numeric := 0; why text; loc timestamp; endt timestamp; hols jsonb;
begin
  ln := coalesce(pr->'lines'->(p_support || '.' || p_service), pr->'lines'->('interpreter.' || p_service), '{}');
  hr := (ln->>'hourly')::numeric; v_half := (ln->>'half_day')::numeric; v_full := (ln->>'full_day')::numeric;
  ap := (ln->>'appointment')::numeric; pm := (ln->>'per_minute')::numeric;
  -- per-minute lines bill to the minute unless the line says otherwise
  rnd := greatest(coalesce((ln->>'rounding_minutes')::int, case when pm is not null and (hr is null or p_service <> 'onsite') then 1 else (pr->>'rounding_minutes')::int end, 1), 1);
  minm := coalesce((ln->>'min_minutes')::int, (pr->>'min_minutes')::int, 0);
  bm := greatest(ceil(greatest(p_minutes, 0)::numeric / rnd)::int * rnd, minm);
  half_m := coalesce((pr->>'half_day_minutes')::int, 240); full_m := coalesce((pr->>'full_day_minutes')::int, 480); ap_m := coalesce((pr->>'appointment_minutes')::int, 120);
  if pm is not null and (hr is null or p_service <> 'onsite') then
    amt := bm * pm; unit := 'per minute';
  elsif ap is not null and p_appt is not null and p_appt = any(array(select jsonb_array_elements_text(coalesce(pr->'appointment_types', '["medical"]')))) and bm <= ap_m then
    amt := ap; unit := 'appointment';
  else
    if hr is not null then hr_amt := hr * bm / 60.0; end if;
    if v_half is not null and bm <= half_m then day_amt := v_half; unit := 'half day';
    elsif v_full is not null and bm <= full_m then day_amt := v_full; unit := 'full day';
    elsif v_full is not null then day_amt := v_full + coalesce(hr, v_full / (full_m / 60.0)) * (bm - full_m) / 60.0; unit := 'full day + extra hours';
    end if;
    if hr_amt is not null and (day_amt is null or hr_amt <= day_amt) then amt := hr_amt; unit := 'hourly';
    elsif day_amt is not null then amt := day_amt;
    else amt := 0; unit := 'no price on this card'; end if;
  end if;
  -- premiums: the single highest that applies
  if p_starts is not null then
    loc := p_starts at time zone 'Europe/London'; endt := loc + make_interval(mins => bm);
    select value into hols from app_settings where key = 'bank_holidays';
    if coalesce(hols, '[]') ? (loc::date)::text and coalesce((pr->>'bank_holiday_pct')::numeric, 0) > prem then prem := (pr->>'bank_holiday_pct')::numeric; why := 'bank holiday'; end if;
    if extract(isodow from loc) >= 6 and coalesce((pr->>'weekend_pct')::numeric, 0) > prem then prem := (pr->>'weekend_pct')::numeric; why := 'weekend'; end if;
    if (loc::time < coalesce(pr->>'day_start', '08:00')::time or endt::time > coalesce(pr->>'day_end', '18:00')::time or endt::date > loc::date)
       and coalesce((pr->>'out_of_hours_pct')::numeric, 0) > prem then prem := (pr->>'out_of_hours_pct')::numeric; why := 'out of hours'; end if;
    if p_created is not null and p_starts - p_created < make_interval(hours => coalesce((pr->>'urgent_hours')::int, 48))
       and coalesce((pr->>'urgent_pct')::numeric, 0) > prem then prem := (pr->>'urgent_pct')::numeric; why := 'urgent'; end if;
  end if;
  amt := amt * (1 + prem / 100.0);
  if p_coworked then amt := amt * coalesce((pr->>'coworker_pct')::numeric, 100) / 100.0; end if;
  amt := amt * (1 - coalesce((pr->>'discount_pct')::numeric, 0) / 100.0);
  return jsonb_build_object('billable', bm, 'unit', unit, 'premium_pct', prem, 'premium', why, 'amount', round(amt, 2),
    'hourly', hr, 'per_minute', pm);
end $$;

-- deep-merge a person's pay overrides over the card's lines
create or replace function private.merge_prices(base jsonb, ov jsonb) returns jsonb language sql immutable as $$
  select coalesce(base, '{}') || (coalesce(ov, '{}') - 'lines') || jsonb_build_object('lines',
    coalesce((select jsonb_object_agg(k, coalesce(base->'lines'->k, '{}') || coalesce(ov->'lines'->k, '{}'))
              from (select jsonb_object_keys(coalesce(base->'lines','{}')) k union select jsonb_object_keys(coalesce(ov->'lines','{}'))) x), '{}')) $$;

-- the professional's pay prices for a date (card version + their overrides + legacy hourly_rate)
create or replace function private.pay_prices(p_person uuid, p_on date) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare p people; v rate_card_versions; pr jsonb;
begin
  select * into p from people where id = p_person;
  v := private.card_version(private.pay_card_for(p_person), p_on);
  pr := private.merge_prices(coalesce(v.prices, '{}'), p.pay_overrides);
  if p.hourly_rate is not null then
    pr := jsonb_set(pr, '{lines}', coalesce((select jsonb_object_agg(k, (pr->'lines'->k) || jsonb_build_object('hourly', p.hourly_rate)) from jsonb_object_keys(coalesce(pr->'lines','{}')) k), '{}'));
  end if;
  return pr || jsonb_build_object('_card', private.pay_card_for(p_person), '_version', v.id, '_employed', coalesce(p.employment = 'employed', false));
end $$;

-- customer prices for a booking (locked version if confirmed, else the version in force on the session date); funding hourly_rate overrides hourly
create or replace function private.customer_prices(b bookings) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare card uuid; v rate_card_versions; fr numeric; pr jsonb;
begin
  card := private.customer_card_for(b);
  if b.rate_version_id is not null then select * into v from rate_card_versions where id = b.rate_version_id;
  else v := private.card_version(card, b.start_date); end if;
  pr := coalesce(v.prices, '{}');
  select hourly_rate into fr from funding_accounts where id = b.funding_id;
  if fr is not null then
    pr := jsonb_set(pr, '{lines}', coalesce((select jsonb_object_agg(k, (pr->'lines'->k) || jsonb_build_object('hourly', fr)) from jsonb_object_keys(coalesce(pr->'lines','{}')) k), '{}'));
  end if;
  return pr || jsonb_build_object('_card', card, '_version', v.id);
end $$;

-- lock the agreed customer price when a booking is confirmed
create or replace function private.lock_booking_rate() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'confirmed' and new.rate_version_id is null then
    new.rate_card_id := private.customer_card_for(new);
    new.rate_version_id := (private.card_version(new.rate_card_id, new.start_date)).id;
  end if;
  return new;
end $$;
drop trigger if exists t_bookings_lock_rate on public.bookings;
create trigger t_bookings_lock_rate before insert or update of status on public.bookings for each row execute function private.lock_booking_rate();

-- ---------- timesheet quote (same keys as before, plus unit/premium/card/internal cost) ----------
create or replace function private.quote_timesheet(p_ts uuid) returns jsonb language plpgsql stable security definer set search_path to 'public' as $function$
declare t timesheets; b bookings; rc jsonb; cp jsonb; pp jsonb; c jsonb; p jsonb; exp numeric; cow boolean;
  c_miles numeric; c_exp numeric; c_travel numeric; p_miles numeric; p_travel numeric; emp boolean; p_time numeric; internal numeric := 0;
begin
  select * into t from timesheets where id = p_ts;
  select * into b from bookings where id = t.booking_id;
  select value into rc from app_settings where key = 'rate_card';
  cp := private.customer_prices(b);
  pp := private.pay_prices(t.interpreter_id, b.start_date);
  cow := coalesce(b.interpreters_needed, 1) > 1;
  c := private.price_session(cp, b.support_type::text, b.service::text, b.appointment_type::text, t.worked_minutes, b.starts_at, b.created_at, cow);
  p := private.price_session(pp, b.support_type::text, b.service::text, b.appointment_type::text, t.worked_minutes, b.starts_at, null, false);
  select coalesce(sum(amount), 0) into exp from timesheet_expenses where timesheet_id = t.id;
  c_miles := round(t.miles * coalesce((cp->>'mileage_rate')::numeric, 0), 2);
  c_exp := case when coalesce((cp->>'expenses_recharged')::boolean, true) then exp else 0 end;
  c_travel := case when coalesce((cp->>'travel_time_charged')::boolean, false) then round(t.travel_minutes * coalesce((cp->>'travel_hourly')::numeric, 0) / 60.0, 2) else 0 end;
  emp := coalesce((pp->>'_employed')::boolean, false);
  p_miles := round(t.miles * coalesce((pp->>'mileage_rate')::numeric, 0), 2);
  p_travel := case when coalesce((pp->>'travel_time_paid')::boolean, false) then round(t.travel_minutes * coalesce((pp->>'travel_hourly')::numeric, 0) / 60.0, 2) else 0 end;
  p_time := (p->>'amount')::numeric;
  if emp then internal := p_time; p_time := 0; end if;
  return jsonb_build_object('worked', t.worked_minutes, 'billable', (c->>'billable')::int,
    'client_rate', c->'hourly', 'client_unit', c->>'unit', 'client_premium', c->>'premium', 'client_premium_pct', c->'premium_pct',
    'client_time', (c->>'amount')::numeric, 'client_mileage', c_miles, 'client_travel', c_travel, 'client_expenses', c_exp,
    'charge', (c->>'amount')::numeric + c_miles + c_travel + c_exp,
    'pay_rate', p->'hourly', 'pay_unit', p->>'unit', 'pay_premium', p->>'premium',
    'pay_time', p_time, 'pay_mileage', p_miles, 'pay_travel', p_travel, 'pay_expenses', exp,
    'payout', p_time + p_miles + p_travel + exp,
    'employed', emp, 'internal_cost', internal,
    'customer_card', (select name from rate_cards where id = (cp->>'_card')::uuid), 'customer_version', cp->'_version',
    'pay_card', (select name from rate_cards where id = (pp->>'_card')::uuid), 'pay_version', pp->'_version',
    'rate_card', coalesce((select name from rate_cards where id = (cp->>'_card')::uuid), rc->>'version'));
end $function$;

-- estimate for a booking before it happens: per candidate (or the allocated professionals)
create or replace function public.booking_estimate(p_booking uuid, p_people uuid[] default null)
returns table (person_id uuid, charge numeric, pay numeric, internal_cost numeric, contribution numeric, margin numeric, customer_card text, customer_unit text, pay_card text, pay_unit text, premium text)
language plpgsql stable security definer set search_path = public as $$
declare b bookings; cp jsonb; c jsonb; who uuid; pp jsonb; p jsonb; emp boolean; ids uuid[];
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  select * into b from bookings where id = p_booking;
  if not found then return; end if;
  cp := private.customer_prices(b);
  c := private.price_session(cp, b.support_type::text, b.service::text, b.appointment_type::text, coalesce(b.duration_minutes, 60), b.starts_at, b.created_at, coalesce(b.interpreters_needed,1) > 1);
  ids := coalesce(p_people, array_remove(array[b.interpreter_id, b.coworker_id], null));
  if array_length(ids, 1) is null then ids := array[null::uuid]; end if;
  foreach who in array ids loop
    pp := case when who is null then coalesce((private.card_version(private.pay_card_for(null), b.start_date)).prices, '{}') || jsonb_build_object('_card', private.pay_card_for(null)) else private.pay_prices(who, b.start_date) end;
    p := private.price_session(pp, b.support_type::text, b.service::text, b.appointment_type::text, coalesce(b.duration_minutes, 60), b.starts_at, null, false);
    emp := coalesce((pp->>'_employed')::boolean, false);
    person_id := who; charge := (c->>'amount')::numeric;
    pay := case when emp then 0 else (p->>'amount')::numeric end;
    internal_cost := case when emp then (p->>'amount')::numeric else 0 end;
    contribution := charge - pay - internal_cost;
    margin := case when charge > 0 then round(100 * contribution / charge, 1) end;
    customer_card := (select name from rate_cards where id = (cp->>'_card')::uuid); customer_unit := c->>'unit';
    pay_card := (select name from rate_cards where id = (pp->>'_card')::uuid); pay_unit := p->>'unit';
    premium := c->>'premium';
    return next;
  end loop;
end $$;
revoke all on function public.booking_estimate(uuid, uuid[]) from public, anon;
grant execute on function public.booking_estimate(uuid, uuid[]) to authenticated;

-- offer pay for interpreters now comes from their pay profile
create or replace function public.my_offer_pay()
returns table (offer_id uuid, billable_minutes int, pay_rate numeric, pay numeric, mileage_rate numeric, blocked text)
language plpgsql stable security definer set search_path = public as $$
declare me uuid := (private.me()).id; o record; pp jsonb; p jsonb;
begin
  if me is null then return; end if;
  for o in select bo.id as oid, b.start_date, b.support_type, b.service, b.appointment_type, b.duration_minutes, b.starts_at from booking_offers bo join bookings b on b.id = bo.booking_id where bo.interpreter_id = me and bo.status = 'sent' loop
    pp := private.pay_prices(me, o.start_date);
    p := private.price_session(pp, o.support_type::text, o.service::text, o.appointment_type::text, coalesce(o.duration_minutes, 60), o.starts_at, null, false);
    offer_id := o.oid; billable_minutes := (p->>'billable')::int; pay_rate := (p->>'hourly')::numeric;
    pay := case when coalesce((pp->>'_employed')::boolean, false) then 0 else (p->>'amount')::numeric end;
    mileage_rate := coalesce((pp->>'mileage_rate')::numeric, 0);
    blocked := private.compliance_block(me, o.start_date);
    return next;
  end loop;
end $$;
revoke all on function private.price_session(jsonb,text,text,text,int,timestamptz,timestamptz,boolean), private.pay_prices(uuid,date), private.customer_prices(bookings), private.card_version(uuid,date), private.customer_card_for(bookings), private.pay_card_for(uuid), private.merge_prices(jsonb,jsonb) from public, anon, authenticated;

-- (3 Dec) cards whose prices start later fall back to Standard for earlier sessions; all seeded drafts activated at Steve's request
