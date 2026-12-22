-- Tests for supabase/migrations/times_prices.sql. Run as postgres after the migration. Ends by raising RESULTS, so nothing is kept.
do $$
declare o text := ''; uf uuid := gen_random_uuid(); uo uuid := gen_random_uuid(); us uuid := gen_random_uuid(); fin uuid; ops uuid; alex uuid; sam uuid; two uuid;
  a uuid; c uuid; d uuid; w uuid; z uuid; f uuid; ts uuid; n int; m int; j jsonb; t text; x numeric; y numeric; tok text; b bookings;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into fin from people where 'finance' = any(roles) and first_name = 'Steve' limit 1;
  select id into ops from people where id::text like 'a0b6ffa9%'; -- ops, no finance
  select id into alex from people where email = 'alex.tester.demo@example.com';
  select id into sam from people where id::text like '0a23c213%';
  select id into two from people where 'interpreter' = any(roles) and id not in (sam, ops, fin, alex) and first_name = 'Steve' and last_name ilike 'test%' limit 1;
  update people set auth_user_id = uf where id = fin; update people set auth_user_id = uo where id = ops; update people set auth_user_id = us where id = sam;
  update people set professions = '{interpreter}', interpreter_level = 'RSLI', nrcpd_expiry = current_date + 400, dbs_expiry = current_date + 400, insurance_expiry = current_date + 400, rtw_expiry = null where id in (sam, two);
  delete from availability where interpreter_id in (sam, two);
  -- a: confirmed, Sam. c: two people, timesheets in. d: offered to Sam and Two. w: timesheet in, Sam. z: Access to Work.
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, interpreter_id, interpreter_name, margin_approved_at, funding_type)
    values ('TP-A', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date + 20, '11:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1, sam, 'Sam', now(), 'self_pay') returning id into a;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, client_id, client_name, interpreters_needed, interpreter_id, coworker_id, funding_type)
    values ('TP-C', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date - 3, '11:00', 120, alex, 'Alex Tester', 2, sam, two, 'self_pay') returning id into c;
  insert into timesheets (booking_id, interpreter_id, start_time, end_time, break_minutes, worked_minutes, submitted_at) values (c, sam, '11:00', '13:00', 0, 120, now() - interval '3 days 2 h'), (c, two, '11:00', '13:00', 0, 120, now() - interval '3 days 1 h');
  update bookings set status = 'timesheet_in' where id = c;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, margin_approved_at, funding_type)
    values ('TP-D', 'app', 'offered', 'remote', 'interpreter', 'other', current_date + 21, '11:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1, now(), 'self_pay') returning id into d;
  insert into booking_offers (booking_id, interpreter_id, status) values (d, sam, 'sent'), (d, two, 'sent');
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, client_id, client_name, interpreters_needed, interpreter_id, funding_type)
    values ('TP-W', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date - 2, '11:00', 60, alex, 'Alex Tester', 1, sam, 'self_pay') returning id into w;
  insert into timesheets (booking_id, interpreter_id, start_time, end_time, break_minutes, worked_minutes, status, submitted_at) values (w, sam, '11:00', '12:00', 0, 60, 'confirmed', now() - interval '3 days') returning id into ts;
  update bookings set status = 'timesheet_in' where id = w;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, client_name, interpreters_needed, interpreter_id, funding_type)
    values ('TP-Z', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date + 22, '11:00', 60, 'Demo AtW', 1, sam, 'atw') returning id into z;

  perform set_config('request.jwt.claims', json_build_object('sub', uo, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';
  begin perform staff_set_price(a, '{"side":"charge","amount":100,"reason":"agreed with them"}'); o := o || E'\nFAIL 1 ops set a price'; exception when others then o := o || E'\nok 1 ' || sqlerrm; end;
  begin insert into booking_prices (booking_id, side, amount, reason) values (a, 'charge', 1, 'x'); o := o || E'\nFAIL 2'; exception when others then o := o || E'\nok 2 ' || sqlerrm; end;
  select charge, pay into x, y from booking_estimate(a);

  execute 'reset role'; perform set_config('request.jwt.claims', json_build_object('sub', uf, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';
  perform staff_set_price(a, '{"side":"charge","amount":"123.45","reason":"agreed with them"}');
  perform staff_set_price(a, jsonb_build_object('side', 'pay', 'person', sam, 'amount', 77, 'reason', 'long journey'));
  select charge || '/' || pay into t from booking_estimate(a); o := o || case when t = '123.45/77.00' then E'\nok' else E'\nFAIL' end || ' 3 estimate was ' || x || '/' || y || ', now ' || t;
  begin perform staff_set_price(a, '{"side":"charge","amount":50,"reason":""}'); o := o || E'\nFAIL 4'; exception when others then o := o || E'\nok 4 ' || sqlerrm; end;
  begin perform staff_set_price(a, '{"side":"charge","amount":-1,"reason":"long enough"}'); o := o || E'\nFAIL 5'; exception when others then o := o || E'\nok 5 ' || sqlerrm; end;
  begin perform staff_set_price(z, '{"side":"charge","amount":50,"reason":"long enough"}'); o := o || E'\nFAIL 6 AtW priced'; exception when others then o := o || E'\nok 6 ' || sqlerrm; end;
  begin perform staff_set_price(a, jsonb_build_object('side', 'pay', 'person', two, 'amount', 77, 'reason', 'long enough')); o := o || E'\nFAIL 7'; exception when others then o := o || E'\nok 7 ' || sqlerrm; end;
  perform staff_set_price(a, '{"side":"charge"}'); select charge into y from booking_estimate(a); o := o || case when y = x then E'\nok' else E'\nFAIL' end || ' 8 removed, back to ' || y;

  -- two interpreters, odd penny
  perform staff_set_price(c, '{"side":"charge","amount":100.01,"reason":"agreed total"}');
  select string_agg(quote->>'charge', '+' order by quote->>'charge'), sum((quote->>'charge')::numeric) into t, x from timesheet_quotes where timesheet_id in (select id from timesheets where booking_id = c);
  o := o || case when x = 100.01 then E'\nok' else E'\nFAIL' end || ' 9 shared price ' || t;
  perform approve_timesheet(c); select charge_total into x from bookings where id = c; o := o || case when x = 100.01 then E'\nok' else E'\nFAIL' end || ' 10 approved at ' || x;
  perform staff_set_price(c, '{"side":"charge","amount":90,"reason":"changed our mind"}');
  select sum(amount), string_agg(reference, ' ' order by reference) into x, t from ledger_entries where booking_id = c and entry_type = 'charge' and status <> 'void'; o := o || case when x = 90 then E'\nok' else E'\nFAIL' end || ' 11 repriced after approval ' || x || ' ' || t;
  perform staff_set_price(c, '{"side":"charge","amount":95,"reason":"and again now"}');
  select sum(amount), string_agg(reference, ' ' order by reference) into x, t from ledger_entries where booking_id = c and entry_type = 'charge' and status <> 'void'; select charge_total into y from bookings where id = c; o := o || case when x = 95 and y = 95 then E'\nok' else E'\nFAIL' end || ' 12 again ' || x || ' ' || t;

  -- ops corrects worked times
  execute 'reset role'; x := (private.quote_timesheet(ts)->>'charge')::numeric; perform set_config('request.jwt.claims', json_build_object('sub', uo, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';
  j := staff_change_worked(ts, '{"start_time":"11:00","end_time":"12:30","break_minutes":"0","note":"stayed 30 min longer"}');
  select status into t from timesheets where id = ts; o := o || case when (j->>'worked')::int = 90 and (j->>'charge')::numeric > x and t = 'submitted' then E'\nok' else E'\nFAIL' end || ' 13 worked ' || j::text || ' was ' || x || ', client asked again: ' || t;
  begin perform staff_change_worked(ts, '{"start_time":"11:00","end_time":"12:30"}'); o := o || E'\nFAIL 14'; exception when others then o := o || E'\nok 14 ' || sqlerrm; end;
  perform approve_timesheet(w); j := staff_change_worked(ts, '{"start_time":"11:00","end_time":"13:00"}');
  select sum(amount) filter (where entry_type = 'charge'), sum(amount) filter (where entry_type <> 'charge'), count(*) into x, y, n from ledger_entries where booking_id = w and status <> 'void';
  o := o || case when x = (j->>'charge')::numeric and y = (j->>'pay')::numeric and n = 2 then E'\nok' else E'\nFAIL' end || ' 15 after approval ' || x || '/' || y || ' lines ' || n || ' ' || j::text;
  execute 'reset role'; update ledger_entries set status = 'invoiced' where booking_id = w and entry_type = 'charge' and status <> 'void'; execute 'set local role authenticated';
  begin perform staff_change_worked(ts, '{"start_time":"11:00","end_time":"14:00"}'); o := o || E'\nFAIL 16 changed an invoiced one'; exception when others then o := o || E'\nok 16 ' || sqlerrm; end;

  -- moving a booking
  begin perform staff_change_time(w, '{"start_time":"15:00"}'); o := o || E'\nFAIL 17'; exception when others then o := o || E'\nok 17 ' || sqlerrm; end;
  begin perform staff_change_time(a, jsonb_build_object('start_date', current_date + 22, 'start_time', '11:30', 'keep', true)); o := o || E'\nFAIL 18 clash'; exception when others then o := o || E'\nok 18 ' || sqlerrm; end;
  j := staff_change_time(a, '{"start_time":"14:00","keep":true}'); select * into b from bookings where id = a;
  o := o || case when b.status = 'confirmed' and b.interpreter_id = sam and to_char(b.starts_at at time zone 'Europe/London', 'HH24:MI') = '14:00' then E'\nok' else E'\nFAIL' end || ' 19 kept ' || j::text;
  select count(*) into n from messages where booking_id = a and kind = 'amended'; select count(*) into m from messages where booking_id = a and kind = 'reminder' and status = 'scheduled';
  o := o || case when n >= 2 then E'\nok' else E'\nFAIL' end || ' 20 told ' || n || ', reminders ' || m;
  j := staff_change_time(a, '{"duration_minutes":90,"keep":false}'); select * into b from bookings where id = a;
  select count(*) into n from booking_offers where booking_id = a and interpreter_id = sam and status = 'sent';
  o := o || case when b.status = 'offered' and b.interpreter_id is null and n = 1 and (j->>'needs_two')::boolean then E'\nok' else E'\nFAIL' end || ' 21 asked again ' || j::text;
  execute 'reset role'; select token into tok from booking_offers where booking_id = a and interpreter_id = sam;
  perform set_config('request.jwt.claims', json_build_object('sub', us, 'role', 'authenticated', 'aal', 'aal1')::text, true); execute 'set local role authenticated';
  select p.pay || ' at ' || p.pay_rate into t from my_offer_pay() p where p.pay = 77; o := o || case when t like '77.00 at%' then E'\nok' else E'\nFAIL' end || ' 22 Sam sees his agreed pay ' || coalesce(t, '-');
  select count(*) into n from booking_prices; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 23 Sam sees ' || n || ' price records';
  begin perform staff_change_time(a, '{"start_time":"15:00"}'); o := o || E'\nFAIL 24'; exception when others then o := o || E'\nok 24 ' || sqlerrm; end;
  begin perform staff_change_worked(ts, '{}'); o := o || E'\nFAIL 25'; exception when others then o := o || E'\nok 25 ' || sqlerrm; end;
  execute 'reset role'; perform accept_offer(tok); select * into b from bookings where id = a; o := o || case when b.status = 'confirmed' and b.interpreter_id = sam then E'\nok' else E'\nFAIL' end || ' 26 accepted again';
  perform set_config('request.jwt.claims', json_build_object('sub', uo, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  select string_agg(token, ',') into t from booking_offers where booking_id = d; execute 'set local role authenticated';
  j := staff_change_time(d, jsonb_build_object('start_date', current_date + 23)); execute 'reset role';
  select count(*) into n from booking_offers where booking_id = d and status = 'sent' and position(token in t) = 0; o := o || case when n = 2 then E'\nok' else E'\nFAIL' end || ' 27 open offers sent again ' || j::text;
  select count(*) into n from pg_proc p where p.proname in ('staff_set_price', 'staff_change_worked', 'staff_change_time', 'requote_booking', 'fixed_charge', 'fixed_pay') and has_function_privilege('anon', p.oid, 'execute');
  o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 28 signed-out visitors can run ' || n;
  select string_agg(action, ',' order by at) into t from booking_log where booking_id = a; o := o || E'\nok 29 history: ' || t;
  raise exception 'RESULTS:%', o;
end $$;
