-- Tests for supabase/migrations/team_notes.sql. Run as postgres after the migration. Ends by raising RESULTS, so nothing is kept.
do $$
declare o text := ''; ur uuid := gen_random_uuid(); ut uuid := gen_random_uuid(); ua uuid := gen_random_uuid(); rich uuid; two uuid; alex uuid; a uuid; nid uuid; n int; t text;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into rich from people where id::text like 'a0b6ffa9%';
  select id into alex from people where email = 'alex.tester.demo@example.com';
  select id into two from people where 'ops' = any(roles) and id <> rich limit 1;
  update people set auth_user_id = ur where id = rich; update people set auth_user_id = ut where id = two; update people set auth_user_id = ua where id = alex;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, client_id, client_name, interpreters_needed)
    values ('TN-A', 'app', 'requested', 'remote', 'interpreter', 'other', current_date + 5, '03:00', 60, alex, 'Alex Tester', 1) returning id into a;
  perform set_config('request.jwt.claims', json_build_object('sub', ur, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';
  nid := staff_add_note(a, E'  Rang the client\nWill call back \n');
  select note || '|' || by_name into t from booking_log where id = nid;
  o := o || case when t like E'Rang the client\nWill call back|_%' then E'\nok' else E'\nFAIL' end || ' 1 note saved with its author';
  begin perform staff_add_note(a, E' \n'); o := o || E'\nFAIL 2 empty'; exception when others then o := o || E'\nok 2 ' || sqlerrm; end;
  begin perform staff_add_note(a, repeat('x', 2001)); o := o || E'\nFAIL 3 long'; exception when others then o := o || E'\nok 3 ' || sqlerrm; end;
  begin insert into booking_log (booking_id, action, note) values (a, 'note', 'x'); o := o || E'\nFAIL 4 direct insert'; exception when others then o := o || E'\nok 4 ' || sqlerrm; end;
  begin delete from booking_log where id = nid; o := o || E'\nFAIL 5 direct delete'; exception when others then o := o || E'\nok 5 ' || sqlerrm; end;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', ut, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';
  select count(*) into n from booking_log where id = nid; o := o || case when n = 1 then E'\nok' else E'\nFAIL' end || ' 6 a colleague can read it';
  begin perform staff_delete_note(nid); o := o || E'\nFAIL 7 colleague deleted it'; exception when others then o := o || E'\nok 7 ' || sqlerrm; end;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  execute 'set local role authenticated';
  select count(*) into n from booking_log; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 8 the client sees ' || n;
  begin perform staff_add_note(a, 'x'); o := o || E'\nFAIL 9'; exception when others then o := o || E'\nok 9 ' || sqlerrm; end;
  begin perform staff_delete_note(nid); o := o || E'\nFAIL 10'; exception when others then o := o || E'\nok 10 ' || sqlerrm; end;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', ur, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';
  perform staff_delete_note(nid); select count(*) into n from booking_log where id = nid; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 11 the author deleted it';
  execute 'reset role';
  insert into booking_log (booking_id, by_id, action) values (a, rich, 'cancelled') returning id into nid;
  execute 'set local role authenticated';
  begin perform staff_delete_note(nid); o := o || E'\nFAIL 12 history deleted'; exception when others then o := o || E'\nok 12 history kept: ' || sqlerrm; end;
  execute 'reset role';
  select count(*) into n from pg_proc p where p.proname in ('staff_add_note', 'staff_delete_note') and has_function_privilege('anon', p.oid, 'execute');
  o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 13 signed-out visitors can run ' || n;
  raise exception 'RESULTS:%', o;
end $$;
