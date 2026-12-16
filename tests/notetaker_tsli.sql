-- Electronic note-taker, RSLI/TSLI and booking purpose checks (migration notetaker_tsli_booking_purpose.sql).
-- Run in the SQL editor after the migration: everything rolls back (the block ends by raising ROLLBACK with the results).
-- Expected: every line starts with "ok".
do $$
declare j jsonb; rs uuid; ts uuid; nt uuid; adm uuid; b1 uuid; b2 uuid; b3 uuid; nb bookings; t text; r text := '';
        ua uuid := gen_random_uuid(); un uuid := gen_random_uuid();
begin
  perform set_config('app.bypass_people_guard', 'on', true);
  insert into people (roles, first_name, email, interpreter_level) values ('{interpreter}', 'TestRSLI', 't-rsli@example.invalid', 'RSLI') returning id into rs;
  insert into people (roles, first_name, email, interpreter_level) values ('{interpreter}', 'TestTSLI', 't-tsli@example.invalid', 'TSLI') returning id into ts;
  insert into people (roles, first_name, email, professions, nrcpd_expiry, auth_user_id) values ('{interpreter}', 'TestNote', 't-note@example.invalid', '{note_taker}', current_date - 10, un) returning id into nt;
  insert into people (roles, first_name, email, auth_user_id) values ('{client,admin}', 'TestAdmin', 't-admin@example.invalid', ua) returning id into adm;

  -- TSLI: blocked from an operation, fine for a GP appointment; RSLI fine for both
  insert into bookings (reference, service, appointment_type, booking_purpose, start_date, starts_at, duration_minutes, status)
    values ('CBSL-TEST-TS1', 'onsite', 'medical', 'surgery', current_date + 7, now() + interval '7 days', 60, 'requested') returning id into b1;
  insert into bookings (reference, service, appointment_type, booking_purpose, start_date, starts_at, duration_minutes, status)
    values ('CBSL-TEST-TS2', 'onsite', 'medical', 'gp', current_date + 8, now() + interval '8 days', 60, 'requested') returning id into b2;
  begin insert into booking_offers (booking_id, interpreter_id) values (b1, ts); r := r || 'FAIL TSLI got an operation offer' || E'\n';
  exception when others then r := r || 'ok: ' || sqlerrm || E'\n'; end;
  insert into booking_offers (booking_id, interpreter_id) values (b2, ts); r := r || 'ok: TSLI offered a GP appointment' || E'\n';
  insert into booking_offers (booking_id, interpreter_id) values (b1, rs); r := r || 'ok: RSLI offered an operation' || E'\n';

  -- Note-taker: interpreter can't be offered it; a note-taker can, even with an expired NRCPD
  insert into bookings (reference, service, support_type, appointment_type, booking_purpose, start_date, starts_at, duration_minutes, status)
    values ('CBSL-TEST-NT1', 'remote', 'note_taker', 'work', 'meeting', current_date + 9, now() + interval '9 days', 60, 'requested') returning id into b3;
  begin insert into booking_offers (booking_id, interpreter_id) values (b3, rs); r := r || 'FAIL interpreter got a note-taker offer' || E'\n';
  exception when others then r := r || 'ok: ' || sqlerrm || E'\n'; end;
  insert into booking_offers (booking_id, interpreter_id) values (b3, nt) returning token into t;
  perform accept_offer(t);
  r := r || 'ok: note-taker accepted, booking ' || (select status::text from bookings where id = b3) || E'\n';

  -- A note-taker line falls back to the CSW price
  r := r || case when (private.price_session('{"lines":{"csw.remote":{"hourly":30},"interpreter.remote":{"hourly":60}}}', 'note_taker', 'remote', 'work', 60, null, null, false)->>'amount')::numeric = 30
    then 'ok: note-taker priced from the CSW line' else 'FAIL note-taker price' end || E'\n';

  -- Staff: Assign now refuses a TSLI for an operation; a phone booking keeps its purpose and summary
  perform set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  begin perform staff_assign(b1, ts, null); r := r || 'FAIL TSLI assigned to an operation' || E'\n';
  exception when others then r := r || case when sqlerrm like '%TSLI%' then 'ok: ' else 'FAIL wrong reason: ' end || sqlerrm || E'\n'; end;
  j := staff_create_booking(jsonb_build_object('client_id', adm, 'service', 'remote', 'support_type', 'note_taker', 'appointment_type', 'work',
    'booking_purpose', 'training', 'summary', 'Fire safety course', 'start_date', current_date + 10, 'start_time', '10:00', 'duration_minutes', 120));
  select * into nb from bookings where id = (j->>'id')::uuid;
  r := r || case when nb.booking_purpose = 'training' and nb.summary = 'Fire safety course' and nb.support_type::text = 'note_taker'
    then 'ok: phone booking saved purpose, summary and note-taker' else 'FAIL phone booking fields: ' || coalesce(nb.booking_purpose, '-') end || E'\n';

  raise exception 'ROLLBACK%', E'\n' || r;
end $$;
