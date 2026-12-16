-- Booking series checks. Run in the SQL editor after supabase/migrations/booking_series.sql: everything rolls back
-- (the block ends by raising with the results).
-- Expected: a weekly web-form-style booking for 6 sessions creates 6 linked bookings (CBSL-x, -2 … -6) with one
-- "request received"; an open-ended fortnightly series stops at the 12-week horizon; a monthly series ending on a date
-- stops there; staff assign one interpreter to the whole series (client gets one "Booked"); staff change the time for
-- later sessions; the client cancels from session 4 on (sessions 1–3 stay); a stranger can't cancel; the nightly
-- top-up creates nothing new for a finished series.
do $$
declare st uuid := gen_random_uuid(); cl uuid := gen_random_uuid(); other uuid := gen_random_uuid(); i1 uuid; cid uuid; r text := '';
        d date := current_date + 9; bid uuid; sid uuid; j jsonb; b4 uuid; n int;
begin
  perform set_config('app.bypass_people_guard', 'on', true);
  insert into people (roles, first_name, email, auth_user_id) values ('{ops}', 'TestOps', 't-ops@example.invalid', st);
  insert into people (roles, first_name, email, auth_user_id) values ('{client}', 'TestSelf', 't-self@example.invalid', cl) returning id into cid;
  insert into people (roles, first_name, email, auth_user_id) values ('{client}', 'TestOther', 't-other@example.invalid', other);
  insert into people (roles, first_name, last_name, email, professions, services, nrcpd_expiry, dbs_expiry, insurance_expiry)
  values ('{interpreter}', 'TestI1', 'A', 't-i1@example.invalid', '{interpreter}', '{remote,onsite}', d + 400, d + 400, d + 400) returning id into i1;

  -- 1. weekly for 6 sessions, inserted the way the web form does (service role)
  insert into bookings (reference, source, status, service, start_date, start_time, duration_minutes, repeats, repeat_count, client_id, client_name, client_email)
  values ('CBSL-TSER01', 'ops', 'requested', 'remote', d, '10:00', 60, 'weekly', 6, cid, 'TestSelf', 't-self@example.invalid') returning id, series_id into bid, sid;
  select series_id into sid from bookings where id = bid;
  r := r || 'weekly x6: ' || (select string_agg(reference || '@' || start_date, ', ' order by series_index) from bookings where series_id = sid) || E'\n';
  r := r || 'series: ' || (select concat_ws(' | ', status, generated, max_sessions) from booking_series where id = sid) || E'\n';
  r := r || 'acks: ' || (select count(*) from messages where booking_id in (select id from bookings where series_id = sid) and kind = 'requested') || E'\n';

  -- 2. open-ended fortnightly: stops at the horizon (12 weeks => 7 sessions from d if d is within the first fortnight)
  insert into bookings (reference, source, status, service, start_date, start_time, duration_minutes, repeats, client_id)
  values ('CBSL-TSER02', 'web_form', 'requested', 'remote', d, '15:00', 60, 'fortnightly', cid);
  r := r || 'fortnightly open: ' || (select concat_ws(' | ', s.status, s.generated, max(b.start_date)) from booking_series s join bookings b on b.series_id = s.id where s.reference = 'CBSL-TSER02' group by s.id) || E'\n';

  -- 3. monthly until a date ~ 2.5 months on: 3 sessions
  insert into bookings (reference, source, status, service, start_date, start_time, duration_minutes, repeats, repeat_until, client_id)
  values ('CBSL-TSER03', 'web_form', 'requested', 'remote', d, '09:00', 60, 'monthly', (d + interval '75 days')::date, cid);
  r := r || 'monthly until: ' || (select concat_ws(' | ', s.status, s.generated) from booking_series s where s.reference = 'CBSL-TSER03') || E'\n';

  -- 4. staff assign one interpreter to the whole weekly series
  perform set_config('request.jwt.claims', json_build_object('sub', st, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  j := staff_assign_series(bid, i1, 'agreed for the block');
  r := r || 'assign series: ' || jsonb_array_length(j->'assigned') || ' assigned, ' || jsonb_array_length(j->'skipped') || ' skipped' || E'\n';
  r := r || 'statuses: ' || (select string_agg(status::text, ',' order by series_index) from bookings where series_id = sid) || E'\n';
  r := r || 'client Booked msgs live: ' || (select count(*) from messages where booking_id in (select id from bookings where series_id = sid) and kind = 'confirmed' and role = 'client' and status = 'scheduled')
       || ', interpreter: ' || (select count(*) from messages where booking_id in (select id from bookings where series_id = sid) and kind = 'confirmed' and role = 'interpreter' and status = 'scheduled') || E'\n';

  -- 5. staff move later sessions (from session 3) to 11:00
  select id into b4 from bookings where series_id = sid and series_index = 3;
  j := staff_update_series(b4, '{"start_time":"11:00"}');
  r := r || 'update from 3: ' || j::text || ' -> ' || (select string_agg(start_time, ',' order by series_index) from bookings where series_id = sid) || E'\n';

  -- 6. a stranger can't cancel; the client cancels from session 4
  perform set_config('request.jwt.claims', json_build_object('sub', other, 'role', 'authenticated')::text, true);
  begin perform cancel_series(bid, 'x'); r := r || 'FAIL stranger cancelled' || E'\n';
  exception when others then r := r || 'ok stranger: ' || sqlerrm || E'\n'; end;
  perform set_config('request.jwt.claims', json_build_object('sub', cl, 'role', 'authenticated')::text, true);
  select id into b4 from bookings where series_id = sid and series_index = 4;
  j := cancel_series(b4, 'Course finished early');
  r := r || 'cancel from 4: ' || j::text || ' -> ' || (select string_agg(status::text, ',' order by series_index) from bookings where series_id = sid) || E'\n';
  r := r || 'series after: ' || (select concat_ws(' | ', status, ends_on) from booking_series where id = sid) || E'\n';
  r := r || 'client cancel msgs live: ' || (select count(*) from messages where booking_id in (select id from bookings where series_id = sid) and kind = 'cancelled' and role = 'client' and status = 'scheduled') || E'\n';

  -- 7. the client can make a still-requested single booking repeat; not twice
  insert into bookings (reference, source, status, service, start_date, start_time, duration_minutes, client_id)
  values ('CBSL-TSER04', 'app', 'requested', 'remote', d + 1, '13:00', 30, cid) returning id into bid;
  j := start_series(bid, 'weekly', null, 3);
  r := r || 'start_series: ' || j::text || E'\n';
  begin perform start_series(bid, 'weekly', null, 3); r := r || 'FAIL started twice' || E'\n';
  exception when others then r := r || 'ok twice: ' || sqlerrm || E'\n'; end;

  -- 8. nightly top-up adds nothing to finished series
  perform set_config('request.jwt.claims', '', true);
  n := private.series_extend_all();
  r := r || 'nightly top-up created: ' || n || E'\n';
  raise exception 'RESULTS%', E'\n' || r;
end $$;
