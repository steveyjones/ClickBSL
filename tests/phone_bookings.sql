-- Phone bookings checks. Run in the SQL editor: everything rolls back (the block ends by raising with the results).
-- Expected: staff create + assign confirms the booking, skips "request received", queues "Booked" for client and
-- interpreter; clash and expired-DBS are blocked; non-staff refused; a new caller is created with a +44 phone.
do $$
declare st uuid := gen_random_uuid(); cl uuid := gen_random_uuid(); i1 uuid; i2 uuid; i3 uuid; r text := ''; j jsonb; j2 jsonb; d date := current_date + 9;
begin
  perform set_config('app.bypass_people_guard','on',true);
  insert into people (roles, first_name, email, auth_user_id) values ('{ops}','TestOps','t-ops@example.invalid', st);
  insert into people (roles, first_name, email, auth_user_id) values ('{client}','TestSelf','t-self@example.invalid', cl);
  insert into people (roles, first_name, last_name, email, professions, nrcpd_expiry, dbs_expiry, insurance_expiry) values ('{interpreter}','TestI1','A','t-i1@example.invalid','{interpreter}', d+300, d+300, d+300) returning id into i1;
  insert into people (roles, first_name, last_name, email, professions, nrcpd_expiry, dbs_expiry, insurance_expiry) values ('{interpreter}','TestI2','B','t-i2@example.invalid','{interpreter}', d+300, d-1, d+300) returning id into i2;
  insert into people (roles, first_name, last_name, email, professions, nrcpd_expiry, dbs_expiry, insurance_expiry) values ('{interpreter}','TestI3','C','t-i3@example.invalid','{interpreter}', d+300, d+300, d+300) returning id into i3;

  perform set_config('request.jwt.claims', json_build_object('sub', cl, 'role','authenticated','aal','aal1')::text, true);
  begin perform staff_create_booking('{}'); r := r || 'FAIL client could use staff_create_booking' || E'\n';
  exception when others then r := r || 'ok non-staff: ' || sqlerrm || E'\n'; end;

  perform set_config('request.jwt.claims', json_build_object('sub', st, 'role','authenticated','aal','aal2')::text, true);
  j := staff_create_booking(jsonb_build_object('first_name','Phone','last_name','Caller','email','T-Caller@Example.invalid','phone','07700 900123',
        'service','remote','start_date', d,'start_time','10:00','duration_minutes',90,'interpreter_id', i1, 'assign_note','agreed on phone'));
  r := r || 'create+assign: ' || j::text || E'\n';
  r := r || 'new caller: ' || (select concat_ws(' | ', email, phone, roles::text) from people where id = (j->>'client_id')::uuid) || E'\n';
  r := r || 'booking: ' || (select concat_ws(' | ', status, source, interpreter_name, platform) from bookings where id = (j->>'id')::uuid) || E'\n';
  r := r || 'messages: ' || coalesce((select string_agg(role || ':' || kind, ', ' order by role, kind) from messages where booking_id = (j->>'id')::uuid), 'none') || E'\n';
  r := r || 'audit offer: ' || (select status || ' ' || reasons::text from booking_offers where booking_id = (j->>'id')::uuid) || E'\n';

  -- same caller again by email: no duplicate person
  j2 := staff_create_booking(jsonb_build_object('first_name','Phone','email','t-caller@example.invalid','service','onsite','postcode','m1 1aa','start_date', d,'start_time','10:30','duration_minutes',60));
  r := r || 'same person reused: ' || ((j2->>'client_id') = (j->>'client_id'))::text || ', status ' || (j2->>'status') || E'\n';
  r := r || 'ack for unassigned: ' || coalesce((select string_agg(role || ':' || kind, ', ') from messages where booking_id = (j2->>'id')::uuid), 'none') || E'\n';
  begin perform staff_assign((j2->>'id')::uuid, i1, null); r := r || 'FAIL clash allowed' || E'\n';
  exception when others then r := r || 'ok clash: ' || sqlerrm || E'\n'; end;
  begin perform staff_assign((j2->>'id')::uuid, i2, null); r := r || 'FAIL expired DBS allowed' || E'\n';
  exception when others then r := r || 'ok expired: ' || sqlerrm || E'\n'; end;
  insert into booking_offers (booking_id, interpreter_id) values ((j2->>'id')::uuid, i1);
  perform staff_assign((j2->>'id')::uuid, i3, null);
  r := r || 'assign later: ' || (select concat_ws(' | ', status, interpreter_name) from bookings where id = (j2->>'id')::uuid)
       || '; other offer now ' || (select status from booking_offers where booking_id = (j2->>'id')::uuid and interpreter_id = i1) || E'\n';
  begin perform staff_create_booking(jsonb_build_object('client_id', cl, 'service','remote','start_date', current_date - 1,'start_time','10:00')); r := r || 'FAIL past date allowed' || E'\n';
  exception when others then r := r || 'ok past: ' || sqlerrm || E'\n'; end;
  raise exception 'RESULTS%', E'\n' || r;
end $$;
