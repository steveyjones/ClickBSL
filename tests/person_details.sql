-- Tests for supabase/migrations/person_details.sql. Run as postgres after the migration. Ends by raising RESULTS, so nothing is kept.
do $$
declare o text := ''; us uuid := gen_random_uuid(); uw uuid := gen_random_uuid(); st uuid; w uuid; n int; m0 int; m1 int; t text;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into st from people where id::text like 'a0b6ffa9%';
  insert into people (roles, first_name, last_name, email) values ('{interpreter,client}', 'Pd', 'Test', 'pd-test@example.com') returning id into w;
  update people set auth_user_id = us where id = st; update people set auth_user_id = uw where id = w;
  select count(*) into m0 from messages;
  perform set_config('request.jwt.claims', json_build_object('sub', us, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';
  insert into person_details (person_id, availability, dbs_update_service) values (w, 'Mondays', 'yes');
  select updated_by::text into t from person_details where person_id = w; o := o || case when t = st::text then E'\nok' else E'\nFAIL' end || ' 1 staff add, and it records who';
  update person_details set availability = 'Tuesdays' where person_id = w;
  select availability into t from person_details where person_id = w; o := o || case when t = 'Tuesdays' then E'\nok' else E'\nFAIL' end || ' 2 staff change';
  begin update person_details set dbs_update_service = 'maybe' where person_id = w; o := o || E'\nFAIL 3'; exception when others then o := o || E'\nok 3 only yes or no'; end;
  begin delete from person_details where person_id = w; o := o || E'\nFAIL 4'; exception when others then o := o || E'\nok 4 no deleting'; end;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', uw, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  execute 'set local role authenticated';
  select count(*) into n from person_details; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 5 the person themselves sees ' || n;
  update person_details set notes = 'x' where person_id = w; get diagnostics n = row_count; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 6 and changes ' || n;
  execute 'reset role'; execute 'set local role anon';
  begin select count(*) into n from person_details; o := o || E'\nFAIL 7'; exception when others then o := o || E'\nok 7 signed out: refused'; end;
  execute 'reset role';
  select count(*) into m1 from messages; o := o || case when m0 = m1 then E'\nok' else E'\nFAIL' end || ' 8 no messages made';
  raise exception 'RESULTS %', o;
end $$;
