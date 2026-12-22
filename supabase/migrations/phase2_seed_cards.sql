-- Seed rate cards. Standard cards copy today's rate card, so nothing changes until finance activates or assigns another card.
insert into app_settings(key, value) values ('bank_holidays', '["2026-12-25","2026-12-28","2027-01-01","2027-03-26","2027-03-29","2027-05-03","2027-05-31","2027-08-30","2027-12-27","2027-12-28","2028-01-03","2028-04-14","2028-04-17","2028-05-01","2028-05-29","2028-08-28","2028-12-25","2028-12-26"]')
  on conflict (key) do nothing;

do $$
declare rc jsonb; c uuid; common jsonb;
begin
  if exists (select 1 from rate_cards) then return; end if;
  select value into rc from app_settings where key = 'rate_card';
  common := jsonb_build_object('rounding_minutes', coalesce((rc->>'rounding_minutes')::int, 15), 'half_day_minutes', 240, 'full_day_minutes', 480,
    'appointment_minutes', 120, 'appointment_types', '["medical"]'::jsonb, 'day_start', '08:00', 'day_end', '18:00',
    'out_of_hours_pct', 0, 'weekend_pct', 0, 'bank_holiday_pct', 0, 'urgent_pct', 0, 'urgent_hours', 48, 'coworker_pct', 100, 'discount_pct', 0);

  -- customer: Standard (active) = today's prices
  insert into rate_cards(name, kind, category, status, is_standard, notes) values ('Standard', 'customer', 'Direct commercial', 'active', true,
    'Copied from the original rate card. Used for anyone without another card.') returning id into c;
  insert into rate_card_versions(card_id, effective_from, prices, note) values (c, '2026-01-01', common || jsonb_build_object(
    'lines', jsonb_build_object(
      'interpreter.onsite', jsonb_build_object('hourly', (rc->'client_hourly'->>'onsite')::numeric, 'min_minutes', (rc->'minimum_minutes'->>'onsite')::int),
      'interpreter.remote', jsonb_build_object('hourly', (rc->'client_hourly'->>'remote')::numeric, 'min_minutes', (rc->'minimum_minutes'->>'remote')::int),
      'interpreter.on_demand', jsonb_build_object('hourly', (rc->'client_hourly'->>'on_demand')::numeric, 'min_minutes', (rc->'minimum_minutes'->>'on_demand')::int)),
    'mileage_rate', coalesce((rc->>'mileage_rate_client')::numeric, 0.45), 'expenses_recharged', coalesce((rc->>'expenses_recharged')::boolean, true),
    'travel_time_charged', false, 'travel_hourly', 0, 'late_cancel_share', coalesce((rc->>'late_cancel_share')::numeric, 1), 'late_cancel_hours', 48), 'Starting prices');

  -- customer: Access to Work (draft, Rich's brief: established rates; VAT treatment to confirm)
  insert into rate_cards(name, kind, category, status, default_for, notes) values ('Access to Work', 'customer', 'Access to Work', 'draft', '{atw}',
    'Established ATW rates from Rich''s brief. Out-of-hours = +20% (£72/hr). VAT treatment to confirm. Applies to ATW bookings once active.') returning id into c;
  insert into rate_card_versions(card_id, effective_from, prices, note) values (c, '2027-01-01', common || jsonb_build_object('out_of_hours_pct', 20, 'weekend_pct', 20, 'bank_holiday_pct', 20,
    'lines', jsonb_build_object('interpreter.onsite', jsonb_build_object('hourly', 60, 'half_day', 240, 'full_day', 480, 'min_minutes', 60),
                                'interpreter.remote', jsonb_build_object('hourly', 60, 'half_day', 240, 'full_day', 480, 'min_minutes', 30)),
    'mileage_rate', 0.45, 'expenses_recharged', true), 'From Rich''s brief, 2 Dec 2026');

  -- customer: Education (draft)
  insert into rate_cards(name, kind, category, status, notes) values ('Education', 'customer', 'Education', 'draft',
    'Indicative education rates from Rich''s brief: 3-hour minimum, whole-hour rounding, +50% evenings and weekends. To verify.') returning id into c;
  insert into rate_card_versions(card_id, effective_from, prices, note) values (c, '2027-01-01', common || jsonb_build_object('rounding_minutes', 60, 'min_minutes', 180,
    'out_of_hours_pct', 50, 'weekend_pct', 50, 'bank_holiday_pct', 50,
    'lines', jsonb_build_object('interpreter.onsite', jsonb_build_object('hourly', 70), 'interpreter.remote', jsonb_build_object('hourly', 70),
                                'csw.onsite', jsonb_build_object('hourly', 45), 'csw.remote', jsonb_build_object('hourly', 45)),
    'mileage_rate', 0.45, 'expenses_recharged', true), 'From Rich''s brief, 2 Dec 2026');

  -- customer: TLS (proposed, draft)
  insert into rate_cards(name, kind, category, status, notes) values ('TLS (proposed)', 'customer', 'TLS contract', 'draft',
    'Proposed TLS rates from Rich''s brief, not agreed. Same price whether a freelance or employed interpreter is allocated.') returning id into c;
  insert into rate_card_versions(card_id, effective_from, prices, note) values (c, '2027-01-01', common || jsonb_build_object(
    'lines', jsonb_build_object('interpreter.onsite', jsonb_build_object('half_day', 345, 'full_day', 685, 'appointment', 345),
                                'interpreter.remote', jsonb_build_object('per_minute', 2.68), 'interpreter.on_demand', jsonb_build_object('per_minute', 2.68)),
    'appointment_types', '["medical"]'::jsonb, 'mileage_rate', 0.45, 'expenses_recharged', true), 'Proposed rates, Rich''s brief');

  -- customer: Remote enterprise (draft)
  insert into rate_cards(name, kind, category, status, notes) values ('Remote enterprise (proposed)', 'customer', 'Enterprise', 'draft',
    'Historical enterprise remote rate £2.00/min. Separate from retail pay-as-you-go minutes.') returning id into c;
  insert into rate_card_versions(card_id, effective_from, prices, note) values (c, '2027-01-01', common || jsonb_build_object(
    'lines', jsonb_build_object('interpreter.remote', jsonb_build_object('per_minute', 2.00), 'interpreter.on_demand', jsonb_build_object('per_minute', 2.00))), 'Rich''s brief');

  -- professional: Standard freelance pay (active) = today's interpreter rates
  insert into rate_cards(name, kind, category, status, is_standard, notes) values ('Standard freelance pay', 'professional', 'Freelance', 'active', true,
    'Copied from the original rate card. Used for any professional without their own pay card.') returning id into c;
  insert into rate_card_versions(card_id, effective_from, prices, note) values (c, '2026-01-01', common || jsonb_build_object(
    'lines', jsonb_build_object(
      'interpreter.onsite', jsonb_build_object('hourly', (rc->'interpreter_hourly'->>'onsite')::numeric, 'min_minutes', (rc->'minimum_minutes'->>'onsite')::int),
      'interpreter.remote', jsonb_build_object('hourly', (rc->'interpreter_hourly'->>'remote')::numeric, 'min_minutes', (rc->'minimum_minutes'->>'remote')::int),
      'interpreter.on_demand', jsonb_build_object('hourly', (rc->'interpreter_hourly'->>'on_demand')::numeric, 'min_minutes', (rc->'minimum_minutes'->>'on_demand')::int)),
    'mileage_rate', coalesce((rc->>'mileage_rate_pay')::numeric, 0.45), 'travel_time_paid', coalesce((rc->>'travel_time_paid')::boolean, false),
    'travel_hourly', coalesce((rc->>'travel_hourly_pay')::numeric, 0), 'cancel_share', coalesce((rc->>'late_cancel_share')::numeric, 1)), 'Starting rates');

  -- professional: TLS medical freelance (draft)
  insert into rate_cards(name, kind, category, status, notes) values ('TLS medical freelance pay', 'professional', 'Freelance', 'draft',
    'Historical TLS interpreter fees: full day £360, half day £180, medical/specialist appointment £180.') returning id into c;
  insert into rate_card_versions(card_id, effective_from, prices, note) values (c, '2027-01-01', common || jsonb_build_object(
    'lines', jsonb_build_object('interpreter.onsite', jsonb_build_object('half_day', 180, 'full_day', 360, 'appointment', 180)),
    'appointment_types', '["medical"]'::jsonb, 'mileage_rate', 0.45), 'Rich''s brief');

  -- professional: employed internal cost (draft)
  insert into rate_cards(name, kind, category, status, notes) values ('Employed interpreter – internal cost', 'professional', 'Employed', 'draft',
    'Internal cost allocation for employed interpreters (not paid out; used for contribution). Full day £230, half day £115 — update for 2027.') returning id into c;
  insert into rate_card_versions(card_id, effective_from, prices, note) values (c, '2027-01-01', common || jsonb_build_object(
    'lines', jsonb_build_object('interpreter.onsite', jsonb_build_object('half_day', 115, 'full_day', 230), 'interpreter.remote', jsonb_build_object('half_day', 115, 'full_day', 230))), 'Rich''s brief');
end $$;

-- lock confirmed bookings to the card/version in force now
update bookings b set rate_card_id = private.customer_card_for(b) where b.status = 'confirmed' and b.rate_version_id is null;
update bookings b set rate_version_id = (private.card_version(b.rate_card_id, b.start_date)).id where b.status = 'confirmed' and b.rate_version_id is null and b.rate_card_id is not null;
