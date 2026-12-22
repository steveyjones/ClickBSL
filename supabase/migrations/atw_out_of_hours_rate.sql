-- Out-of-hours rate on each award (Steve, 18 Dec 2026).
-- Sally: always bill what the award letter says. Letters give a flat out-of-hours / weekend rate (often £72) on top of
-- the hourly rate (£52, £60, £66...). The shared "Access to Work" card adds a % instead, which only gives £72 from £60.
--  * funding_accounts.out_of_hours_rate: the award letter's flat rate for weekends, bank holidays and out-of-hours sessions.
--    When set, a session that attracts a weekend / bank holiday / out-of-hours premium is billed WHOLLY at this rate
--    instead of hourly + the card's %. Urgent premiums are unchanged.
--  * When an award has its own hourly rate, the card's half-day / full-day prices are ignored for it: they were set for
--    £60/hr and would undercharge a £66 award (4 h = £264, but the £240 half-day price won as the cheaper).
--  * set_funding_rates RPC for the Finance dashboard; apply_crm_funding pulls the new CRM field back.

alter table public.funding_accounts add column if not exists out_of_hours_rate numeric(10,2)
  check (out_of_hours_rate is null or out_of_hours_rate > 0);
comment on column public.funding_accounts.out_of_hours_rate is
  'Flat hourly rate from the award letter for weekend, bank holiday and out-of-hours sessions (whole session). Null = card % applies.';

CREATE OR REPLACE FUNCTION private.customer_prices(b bookings)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare card uuid; v rate_card_versions; fr numeric; fo numeric; pr jsonb;
begin
  card := private.customer_card_for(b);
  if b.rate_version_id is not null then select * into v from rate_card_versions where id = b.rate_version_id;
  else v := private.card_version(card, b.start_date); end if;
  if v.id is null then
    card := (select id from rate_cards where kind = 'customer' and is_standard and status = 'active');
    v := private.card_version(card, b.start_date);
  end if;
  pr := coalesce(v.prices, '{}');
  select hourly_rate, out_of_hours_rate into fr, fo from funding_accounts where id = b.funding_id;
  if fr is not null then
    -- the award's own hourly rate replaces the card's, and the card's day prices (set for its own rate) are dropped
    pr := jsonb_set(pr, '{lines}', coalesce((select jsonb_object_agg(k, ((pr->'lines'->k) - 'half_day' - 'full_day') || jsonb_build_object('hourly', fr)) from jsonb_object_keys(coalesce(pr->'lines','{}')) k), '{}'));
  end if;
  if fo is not null then pr := pr || jsonb_build_object('premium_hourly', fo); end if;
  return pr || jsonb_build_object('_card', card, '_version', v.id);
end $function$;

CREATE OR REPLACE FUNCTION private.price_session(pr jsonb, p_support text, p_service text, p_appt text, p_minutes integer, p_starts timestamp with time zone, p_created timestamp with time zone, p_coworked boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare ln jsonb; rnd int; minm int; bm int; amt numeric; unit text; hr numeric; v_half numeric; v_full numeric; ap numeric; pm numeric;
  half_m int; full_m int; ap_m int; day_amt numeric; hr_amt numeric; prem numeric := 0; why text; loc timestamp; endt timestamp; hols jsonb;
  ph numeric := (pr->>'premium_hourly')::numeric; flat boolean := false;
begin
  ln := coalesce(pr->'lines'->(p_support || '.' || p_service), case when p_support = 'note_taker' then pr->'lines'->('csw.' || p_service) end, pr->'lines'->('interpreter.' || p_service), '{}');
  hr := (ln->>'hourly')::numeric; v_half := (ln->>'half_day')::numeric; v_full := (ln->>'full_day')::numeric;
  ap := (ln->>'appointment')::numeric; pm := (ln->>'per_minute')::numeric;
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
  -- award letter's flat out-of-hours rate: the whole session at that rate instead of hourly + %
  if ph is not null and prem > 0 and why in ('weekend', 'bank holiday', 'out of hours') and unit = 'hourly' then
    amt := ph * bm / 60.0; flat := true;
  else
    amt := amt * (1 + prem / 100.0);
  end if;
  if p_coworked then amt := amt * coalesce((pr->>'coworker_pct')::numeric, 100) / 100.0; end if;
  amt := amt * (1 - coalesce((pr->>'discount_pct')::numeric, 0) / 100.0);
  return jsonb_build_object('billable', bm, 'unit', unit, 'premium_pct', case when flat then 0 else prem end, 'premium', why, 'amount', round(amt, 2),
    'hourly', case when flat then ph else hr end, 'per_minute', pm, 'premium_hourly', case when flat then ph end);
end $function$;

-- Finance dashboard: the award letter's rates
CREATE OR REPLACE FUNCTION public.set_funding_rates(p_funding uuid, p_hourly numeric, p_out_of_hours numeric)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  if p_hourly is not null and (p_hourly <= 0 or p_hourly > 500) then raise exception 'The hourly rate doesn''t look right'; end if;
  if p_out_of_hours is not null and (p_out_of_hours <= 0 or p_out_of_hours > 500) then raise exception 'The out-of-hours rate doesn''t look right'; end if;
  update funding_accounts set hourly_rate = p_hourly, out_of_hours_rate = p_out_of_hours where id = p_funding;
end $function$;
revoke all on function public.set_funding_rates(uuid, numeric, numeric) from public, anon;
grant execute on function public.set_funding_rates(uuid, numeric, numeric) to authenticated;

CREATE OR REPLACE FUNCTION public.apply_crm_funding(p_id uuid, p jsonb, p_crm_updated timestamp with time zone)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare f public.funding_accounts; changed boolean;
begin
  select * into f from public.funding_accounts where id = p_id for update;
  if not found then return false; end if;
  if f.crm_pulled_at is not null and p_crm_updated <= f.crm_pulled_at then return false; end if;
  update public.funding_accounts set
    atw_reference      = case when p ? 'atw_reference'      then nullif(p->>'atw_reference','')                 else atw_reference end,
    start_date         = case when p ? 'start_date'         then nullif(p->>'start_date','')::date              else start_date end,
    end_date           = case when p ? 'end_date'           then nullif(p->>'end_date','')::date                else end_date end,
    award_amount       = case when p ? 'award_amount'       then nullif(p->>'award_amount','')::numeric         else award_amount end,
    hourly_rate        = case when p ? 'hourly_rate'        then nullif(p->>'hourly_rate','')::numeric          else hourly_rate end,
    out_of_hours_rate  = case when p ? 'out_of_hours_rate'  then nullif(nullif(p->>'out_of_hours_rate','')::numeric, 0) else out_of_hours_rate end,
    invoice_email      = case when p ? 'invoice_email'      then nullif(lower(p->>'invoice_email'),'')          else invoice_email end,
    po_number          = case when p ? 'po_number'          then nullif(p->>'po_number','')                     else po_number end,
    notes              = case when p ? 'notes'              then nullif(p->>'notes','')                         else notes end,
    manager_name       = case when p ? 'manager_name'       then nullif(p->>'manager_name','')                  else manager_name end,
    manager_email      = case when p ? 'manager_email'      then nullif(lower(p->>'manager_email'),'')          else manager_email end,
    opening_used       = case when p ? 'opening_used'       then coalesce(nullif(p->>'opening_used','')::numeric,0) else opening_used end,
    payer_organisation = case when p ? 'payer_organisation' then nullif(p->>'payer_organisation','')            else payer_organisation end,
    award_letter_date  = case when p ? 'award_letter_date'  then nullif(p->>'award_letter_date','')::date       else award_letter_date end,
    hours_allowed      = case when p ? 'hours_allowed'      then nullif(p->>'hours_allowed','')::numeric        else hours_allowed end,
    hours_allowed_period = case when p ? 'hours_allowed_period' and p->>'hours_allowed_period' in ('week','month','year') then p->>'hours_allowed_period' else hours_allowed_period end,
    atw_adviser_name   = case when p ? 'atw_adviser_name'   then nullif(p->>'atw_adviser_name','')              else atw_adviser_name end,
    atw_adviser_email  = case when p ? 'atw_adviser_email'  then nullif(lower(p->>'atw_adviser_email'),'')      else atw_adviser_email end,
    crm_pulled_at = p_crm_updated
  where id = p_id;
  select (f.award_amount, f.opening_used) is distinct from (x.award_amount, x.opening_used) into changed from public.funding_accounts x where x.id = p_id;
  if changed then perform private.recalc_funding(p_id); end if;
  insert into public.settings_history (key, old_value, new_value, changed_at)
    select 'funding_from_crm:' || p_id, to_jsonb(f), p, now()
    where exists (select 1 from information_schema.columns where table_schema='public' and table_name='settings_history' and column_name='old_value');
  return true;
end $function$;
