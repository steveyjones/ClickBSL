-- Tests for supabase/migrations/staff_cancel_swap.sql. Run as postgres AFTER the migration (or in the same call, before it is live).
-- One block that ends by raising RESULTS, so nothing is kept: bookings, ledger lines, messages and background calls all roll back.
do $$
declare
  o text := ''; uid_rich uuid := gen_random_uuid(); uid_alex uuid := gen_random_uuid(); rich uuid; alex uuid; sam uuid; two uuid;
  a uuid; c uuid; y uuid; ts uuid; s1 uuid; cl uuid; f uuid; j jsonb; n int; m int; b bookings; t text;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into rich from people where id::text like 'a0b6ffa9%';
  select id into alex from people where email = 'alex.tester.demo@example.com';
  select id into sam from people where id::text like '0a23c213%';
  select id into two from people where 'interpreter' = any(roles) and id not in (sam, rich, alex) and first_name = 'Steve' and last_name ilike 'test%' limit 1;
  if two is null then two := rich; end if;
  update people set auth_user_id = uid_rich where id = rich;
  update people set auth_user_id = uid_alex where id = alex;
  update people set professions = '{interpreter}', interpreter_level = 'RSLI', nrcpd_expiry = current_date + 400, dbs_expiry = current_date + 400, insurance_expiry = current_date + 400, rtw_expiry = null where id in (sam, two);
  delete from availability where interpreter_id in (sam, two);

  -- a: tomorrow, needs 1, offered to Sam. c: tomorrow evening, two people confirmed. y: yesterday, confirmed. ts: timesheet in. cl: tomorrow late, confirmed.
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, margin_approved_at)
    values ('SCS-A', 'app', 'offered', 'remote', 'interpreter', 'other', current_date + 1, '03:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1, now()) returning id into a;
  insert into booking_offers (booking_id, interpreter_id, status) values (a, sam, 'sent') returning id into f;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, interpreter_id, coworker_id, interpreter_name, coworker_name, margin_approved_at)
    values ('SCS-C', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date + 1, '05:00', 120, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 2, sam, two, 'Sam', 'Two', now()) returning id into c;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, interpreter_id, interpreter_name)
    values ('SCS-Y', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date - 1, '03:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1, sam, 'Sam') returning id into y;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, client_id, client_name, interpreters_needed, interpreter_id)
    values ('SCS-T', 'app', 'timesheet_in', 'remote', 'interpreter', 'other', current_date - 2, '03:00', 60, alex, 'Alex Tester', 1, sam) returning id into ts;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, interpreter_id, interpreter_name)
    values ('SCS-L', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date + 1, '22:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1, sam, 'Sam') returning id into cl;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform, client_id, client_name, client_email, interpreters_needed, interpreter_id, interpreter_name)
    values ('SCS-S', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date + 1, '20:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', 1, sam, 'Sam') returning id into s1;

  perform set_config('request.jwt.claims', json_build_object('sub', uid_rich, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';

  begin -- 1 offers
    perform staff_remove_offer(f);
    select status::text into t from bookings where id = a; select count(*) into n from booking_offers where booking_id = a and status = 'withdrawn';
    o := o || case when t = 'requested' and n = 1 then E'\nok' else E'\nFAIL' end || ' 1 offer taken back, booking ' || t;
    begin perform staff_remove_offer(f); o := o || E'\nFAIL 1b removed twice'; exception when others then o := o || E'\nok 1b second time refused: ' || sqlerrm; end;
    perform staff_reoffer(a, sam);
    select status::text into t from bookings where id = a; select count(*) into n from booking_offers where booking_id = a and status = 'sent';
    o := o || case when t = 'offered' and n = 1 then E'\nok' else E'\nFAIL' end || ' 1c offered again';
    perform staff_remove_offer((select id from booking_offers where booking_id = a));
    b := staff_assign(a, sam, 'test');
    o := o || case when b.status = 'confirmed' and b.interpreter_id = sam then E'\nok' else E'\nFAIL' end || ' 1d assigned after the offer was taken back';
  exception when others then o := o || E'\nFAIL 1 ' || sqlerrm; end;

  begin -- 2 sick, no cover: nobody charged or paid
    j := staff_cancel_preview(a);
    o := o || case when (j->>'late')::boolean and (j->>'charge')::numeric > 0 and jsonb_array_length(j->'pay') = 1 then E'\nok' else E'\nFAIL' end || ' 2 preview ' || j::text;
    begin perform staff_cancel_booking(a, '{}'); o := o || E'\nFAIL 2a no reason accepted'; exception when others then o := o || E'\nok 2a needs a reason: ' || sqlerrm; end;
    j := staff_cancel_booking(a, '{"reason":"no_cover","note":"Sam is ill"}');
    select count(*) into n from ledger_entries where booking_id = a; select * into b from bookings where id = a;
    o := o || case when n = 0 and b.status = 'cancelled' and b.charge_total = 0 then E'\nok' else E'\nFAIL' end || ' 2b no cover: ledger lines ' || n || ', client sees "' || b.cancellation_reason || '"';
    j := staff_undo_cancel(a, true);
    select * into b from bookings where id = a; select count(*) into n from messages where booking_id = a and kind = 'reminder' and status = 'scheduled';
    o := o || case when b.status = 'confirmed' and b.interpreter_id = sam and b.cancelled_at is null then E'\nok' else E'\nFAIL' end || ' 2c undone, still Sam, reminders ' || n;
  exception when others then o := o || E'\nFAIL 2 ' || sqlerrm; end;

  begin -- 3 client cancels late: charged and paid; undo voids; cancelling again works
    j := staff_cancel_booking(a, '{"reason":"client"}');
    select count(*) into n from ledger_entries where booking_id = a and status <> 'void';
    o := o || case when n = 2 and (j->>'charge')::numeric > 0 and (j->>'pay')::numeric > 0 then E'\nok' else E'\nFAIL' end || ' 3 client late cancel ' || j::text;
    perform staff_undo_cancel(a, true);
    select count(*) into n from ledger_entries where booking_id = a and status <> 'void'; select count(*) into m from ledger_entries where booking_id = a and status = 'void';
    o := o || case when n = 0 and m = 2 then E'\nok' else E'\nFAIL' end || ' 3b undo voids both (' || n || ' live, ' || m || ' void)';
    j := staff_cancel_booking(a, '{"reason":"client","pay":false}');
    select count(*) into n from ledger_entries where booking_id = a and status <> 'void';
    o := o || case when n = 1 and (j->>'pay')::numeric = 0 then E'\nok' else E'\nFAIL' end || ' 3c cancelled again, charge only ' || j::text;
    perform staff_undo_cancel(a, false);
    select * into b from bookings where id = a;
    o := o || case when b.status = 'requested' and b.interpreter_id is null and b.interpreter_name is null then E'\nok' else E'\nFAIL' end || ' 3d undone without the interpreter';
  exception when others then o := o || E'\nFAIL 3 ' || sqlerrm; end;

  begin -- 4 two people: lead comes off, co-worker moves up, Sam can be put back
    j := staff_remove_person(c, sam, '{"reason":"pulled_out","pay":true,"tell_client":true,"note":"flu"}');
    select * into b from bookings where id = c;
    o := o || case when b.interpreter_id = two and b.coworker_id is null and b.status = 'requested' and (j->>'pay')::numeric > 0 then E'\nok' else E'\nFAIL' end || ' 4 lead off, co-worker is lead: ' || j::text;
    select count(*) into n from messages where booking_id = c and ((person_id = sam and kind = 'cancelled' and detail->>'pulled_out' = 'true') or (kind = 'amended' and detail->>'finding' = 'true'));
    select count(*) into m from messages where booking_id = c and kind = 'reminder' and status = 'scheduled';
    o := o || case when n = 2 and m = 0 then E'\nok' else E'\nFAIL' end || ' 4b messages ' || n || ', reminders left ' || m;
    b := staff_assign(c, sam, 'better');
    o := o || case when b.status = 'confirmed' and b.coworker_id = sam then E'\nok' else E'\nFAIL' end || ' 4c refilled';
    j := staff_cancel_booking(c, jsonb_build_object('reason', 'no_cover', 'pay', jsonb_build_array(two)));
    select count(*) into n from ledger_entries where booking_id = c and reference like '%-LCP%' and person_id = two; select count(*) into m from ledger_entries where booking_id = c and reference like '%-LC%';
    o := o || case when n = 1 and m = 1 then E'\nok' else E'\nFAIL' end || ' 4d only the other interpreter paid ' || j::text;
  exception when others then o := o || E'\nFAIL 4 ' || sqlerrm; end;

  begin -- 5 client didn't turn up yesterday
    j := staff_cancel_booking(y, '{"reason":"client","note":"no show"}');
    select count(*) into n from messages where booking_id = y and kind = 'cancelled' and status = 'scheduled';
    o := o || case when (j->>'charge')::numeric > 0 and n = 0 then E'\nok' else E'\nFAIL' end || ' 5 no-show charged, no messages ' || j::text;
    begin perform staff_undo_cancel(y, false); o := o || E'\nFAIL 5b past put back in queue'; exception when others then o := o || E'\nok 5b ' || sqlerrm; end;
    perform staff_undo_cancel(y, true); select status::text into t from bookings where id = y; select count(*) into n from messages where booking_id = y and status = 'scheduled';
    o := o || case when t = 'confirmed' and n = 0 then E'\nok' else E'\nFAIL' end || ' 5c past put back with its interpreter';
    begin perform staff_remove_person(y, sam, '{"reason":"swapped"}'); o := o || E'\nFAIL 5d'; exception when others then o := o || E'\nok 5d ' || sqlerrm; end;
    begin perform staff_cancel_booking(ts, '{"reason":"client"}'); o := o || E'\nFAIL 5e'; exception when others then o := o || E'\nok 5e ' || sqlerrm; end;
  exception when others then o := o || E'\nFAIL 5 ' || sqlerrm; end;

  begin -- 6 series
    perform start_series(s1, 'weekly', null, 3);
    j := staff_cancel_booking(s1, '{"reason":"no_cover","scope":"rest"}');
    select count(*) into n from ledger_entries where booking_id = s1; select count(*) into m from booking_log where action = 'cancelled' and detail->>'series' = 'true';
    o := o || case when (j->>'cancelled')::int = 3 and n = 0 and m >= 3 then E'\nok' else E'\nFAIL' end || ' 6 whole series, nothing charged ' || j::text;
    select count(*) into n from booking_log where booking_id = a;
    o := o || case when n >= 7 then E'\nok' else E'\nFAIL' end || ' 6b history lines on one booking ' || n;
  exception when others then o := o || E'\nFAIL 6 ' || sqlerrm; end;
  execute 'reset role';

  ---------------- client: Alex ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_alex, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  execute 'set local role authenticated';
  begin
    begin perform staff_cancel_booking(cl, '{"reason":"no_cover"}'); o := o || E'\nFAIL 7 client used staff cancel'; exception when others then o := o || E'\nok 7 ' || sqlerrm; end;
    begin perform staff_remove_person(cl, sam, '{"reason":"swapped"}'); o := o || E'\nFAIL 7b'; exception when others then o := o || E'\nok 7b ' || sqlerrm; end;
    begin perform staff_cancel_preview(cl); o := o || E'\nFAIL 7c'; exception when others then o := o || E'\nok 7c ' || sqlerrm; end;
    begin perform private.log_booking(cl, 'x', null, null); o := o || E'\nFAIL 7d'; exception when others then o := o || E'\nok 7d ' || sqlerrm; end;
    select count(*) into n from booking_log; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 7e client sees ' || n || ' history lines';
    t := cancel_booking(cl, 'changed my mind');
    o := o || case when t = 'cancelled_late' then E'\nok' else E'\nFAIL' end || ' 8 client late cancel still charged: ' || t;
  exception when others then o := o || E'\nFAIL 7/8 ' || sqlerrm; end;
  execute 'reset role';
  select count(*) into n from ledger_entries where booking_id = cl; o := o || case when n = 2 then E'\nok' else E'\nFAIL' end || ' 8b charge and pay lines ' || n;
  select count(*) into n from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('staff_cancel_preview', 'staff_cancel_booking', 'staff_undo_cancel', 'staff_remove_offer', 'staff_reoffer', 'staff_remove_person') and has_function_privilege('anon', p.oid, 'execute');
  o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 9 signed-out visitors can run ' || n || ' of these';
  raise exception 'RESULTS:%', o;
end $$;
