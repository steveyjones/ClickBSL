-- Tests for supabase/migrations/client_cancel_alert.sql. Run as postgres AFTER the migration (or in the same call, before it is live).
-- One block that ends by raising RESULTS, so nothing is kept: bookings, ledger lines, messages and background calls all roll back.
do $$
declare
  o text := ''; uid_rich uuid := gen_random_uuid(); uid_alex uuid := gen_random_uuid(); rich uuid; alex uuid; sam uuid; two uuid;
  a uuid; c uuid; d uuid; e uuid; s1 uuid; t text; n int; m int; ch booking_changes; msg messages; j jsonb; cfg jsonb;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into rich from people where id::text like 'a0b6ffa9%';
  select id into alex from people where email = 'alex.tester.demo@example.com';
  select id into sam from people where id::text like '0a23c213%';
  select id into two from people where 'interpreter' = any(roles) and id not in (sam, rich, alex) and first_name = 'Steve' and last_name ilike 'test%' limit 1;
  if two is null then two := rich; end if;
  update people set auth_user_id = uid_rich where id = rich;
  update people set auth_user_id = uid_alex where id = alex;
  update app_settings set value = value || '{"mode":"test","staff_alerts":["team.one@example.com","TEAM.ONE@example.com","team.two@example.com"]}' where key = 'messages' returning value into cfg;

  -- a: confirmed tomorrow. c: offered to Sam, nobody booked, 20 days off. d: needs two, Sam on it, offer out to Two. e: for the team to cancel. s1: series.
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, interpreter_id, interpreter_name)
    values ('CCA-A', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date + 1, '03:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1, sam, 'Sam') returning id into a;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, margin_approved_at)
    values ('CCA-C', 'app', 'offered', 'remote', 'interpreter', 'other', current_date + 20, '03:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1, now()) returning id into c;
  insert into booking_offers (booking_id, interpreter_id, status) values (c, sam, 'sent');
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, interpreter_id, interpreter_name, margin_approved_at)
    values ('CCA-D', 'app', 'offered', 'remote', 'interpreter', 'other', current_date + 21, '03:00', 120, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 2, sam, 'Sam', now()) returning id into d;
  insert into booking_offers (booking_id, interpreter_id, status) values (d, two, 'sent');
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed)
    values ('CCA-E', 'app', 'requested', 'remote', 'interpreter', 'other', current_date + 22, '03:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1) returning id into e;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed)
    values ('CCA-S', 'app', 'requested', 'remote', 'interpreter', 'other', current_date + 23, '03:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1) returning id into s1;

  ---------------- client: Alex ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_alex, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  execute 'set local role authenticated';
  begin perform private.client_cancelled(array[a], 'x'); o := o || E'\nFAIL 0 client can run the alert directly'; exception when others then o := o || E'\nok 0 ' || sqlerrm; end;
  t := cancel_booking(a, 'I am unwell');
  o := o || case when t = 'cancelled_late' then E'\nok' else E'\nFAIL' end || ' 1 late cancel ' || t;
  perform cancel_booking(c, 'Cancelled in app');
  perform cancel_booking(d, '');
  select count(*) into n from messages where role = 'staff'; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 2 client sees ' || n || ' staff messages';
  select count(*) into n from booking_changes where booking_id = a and (after::text || before::text) ~* 'pay|email'; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 2b nothing about pay in what the client can read';
  execute 'reset role';

  select count(*) into n from messages where booking_id = a and role = 'staff' and kind = 'cancelled';
  o := o || case when n = 2 then E'\nok' else E'\nFAIL' end || ' 3 one alert per team address: ' || n;
  select * into msg from messages where booking_id = a and role = 'staff' limit 1;
  o := o || case when jsonb_array_length(msg.detail->'told') = 1 and msg.detail->'tell' = '[]' and (msg.detail->>'charge')::numeric > 0 and (msg.detail->>'soon')::boolean and msg.detail->>'reason' = 'I am unwell' then E'\nok' else E'\nFAIL' end || ' 3b ' || (msg.detail - 'by')::text;
  select count(*) into n from messages where booking_id = a and person_id = sam and kind = 'cancelled' and status = 'scheduled'; select count(*) into m from messages where booking_id = a and person_id = alex and kind = 'cancelled' and status = 'scheduled';
  o := o || case when n = 1 and m = 1 then E'\nok' else E'\nFAIL' end || ' 3c interpreter and client still get their own message';
  select * into ch from booking_changes where booking_id = a;
  o := o || case when ch.outcome = 'cancelled' and ch.released = array[sam] and ch.after->'tell' = '[]' and ch.seen_at is null then E'\nok' else E'\nFAIL' end || ' 3d dashboard line';
  select * into msg from messages where booking_id = c and role = 'staff' limit 1;
  o := o || case when jsonb_array_length(msg.detail->'offered') = 1 and msg.detail->'told' = '[]' and msg.detail->'tell' = '[]' and msg.detail->>'reason' is null and not (msg.detail->>'soon')::boolean then E'\nok' else E'\nFAIL' end || ' 4 open offer ' || (msg.detail - 'by')::text;
  select * into msg from messages where booking_id = d and role = 'staff' limit 1; select * into ch from booking_changes where booking_id = d;
  o := o || case when jsonb_array_length(msg.detail->'tell') = 1 and jsonb_array_length(msg.detail->'offered') = 1 and jsonb_array_length(ch.after->'tell') = 2 then E'\nok' else E'\nFAIL' end || ' 5 half-filled booking: both need telling ' || (msg.detail - 'by')::text;

  ---------------- team cancels: no alert ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_rich, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  perform staff_cancel_booking(e, '{"reason":"client"}');
  select count(*) into n from messages where booking_id = e and role = 'staff'; select count(*) into m from booking_changes where booking_id = e;
  o := o || case when n = 0 and m = 0 then E'\nok' else E'\nFAIL' end || ' 6 no alert when the team cancels';
  perform start_series(s1, 'weekly', null, 3);
  j := staff_cancel_booking((select id from bookings where series_id = (select series_id from bookings where id = s1) and series_index = 3), '{"reason":"office","scope":"rest"}');
  select count(*) into n from messages x join bookings b on b.id = x.booking_id where b.reference like 'CCA-S%' and x.role = 'staff';
  o := o || case when (j->>'cancelled')::int = 1 and n = 0 then E'\nok' else E'\nFAIL' end || ' 6b no alert when the team cancels a series ' || j::text;

  ---------------- client cancels the rest of the series: one alert ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_alex, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  j := cancel_series(s1, 'Course finished');
  select count(*) into n from messages x join bookings b on b.id = x.booking_id where b.reference like 'CCA-S%' and x.role = 'staff'; select count(*) into m from booking_changes x join bookings b on b.id = x.booking_id where b.reference like 'CCA-S%';
  select * into msg from messages where booking_id = s1 and role = 'staff' limit 1;
  o := o || case when (j->>'cancelled')::int = 2 and n = 2 and m = 1 and (msg.detail->>'sessions')::int = 2 then E'\nok' else E'\nFAIL' end || ' 7 series: one alert each, ' || n || ' messages, ' || m || ' dashboard line';

  -- a broken setting must not stop the client cancelling
  update bookings set status = 'requested', cancelled_at = null where id = e;
  update app_settings set value = value || '{"staff_alerts":"not a list"}' where key = 'messages';
  t := cancel_booking(e, 'x'); select status::text into t from bookings where id = e;
  select count(*) into n from sync_log where platform_id = e and not ok and error like 'client cancel alert:%';
  o := o || case when t = 'cancelled' and n = 1 then E'\nok' else E'\nFAIL' end || ' 8 alert fails, booking still ' || t;
  raise exception 'RESULTS:%', o;
end $$;
