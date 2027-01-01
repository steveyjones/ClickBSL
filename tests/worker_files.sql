-- Tests for supabase/migrations/worker_files.sql. Run as postgres after the migration. Ends by raising RESULTS, so nothing is kept.
do $$
declare o text := ''; us uuid := gen_random_uuid(); uw uuid := gen_random_uuid(); st uuid; w uuid; fid uuid; n int; t text; k text;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into st from people where id::text like 'a0b6ffa9%';
  insert into people (roles, first_name, last_name, email) values ('{interpreter}', 'Wf', 'Test', 'wf-test@example.com') returning id into w;
  update people set auth_user_id = us where id = st; update people set auth_user_id = uw where id = w;
  foreach k in array array['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'] loop insert into storage.objects (bucket_id, name) values ('compliance', us || '/' || k); end loop;
  perform set_config('request.jwt.claims', json_build_object('sub', us, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';
  fid := staff_add_worker_file(jsonb_build_object('person_id', w, 'kind', 'cv', 'file_path', us || '/a.pdf', 'file_name', 'CV.pdf'));
  select count(*) into n from worker_files where id = fid; o := o || case when n = 1 then E'\nok' else E'\nFAIL' end || ' 1 staff add and read a CV';
  perform staff_add_worker_file(jsonb_build_object('person_id', w, 'kind', 'dbs', 'file_path', us || '/b.pdf', 'file_name', 'DBS.pdf', 'expiry', current_date + 400));
  select (dbs_expiry = current_date + 400)::text into t from people where id = w; o := o || case when t = 'true' then E'\nok' else E'\nFAIL' end || ' 2 a DBS updates the date';
  begin perform staff_add_worker_file(jsonb_build_object('person_id', w, 'kind', 'dbs', 'file_path', us || '/c.pdf', 'expiry', current_date + 10)); o := o || E'\nFAIL 3'; exception when others then o := o || E'\nok 3 ' || sqlerrm; end;
  begin perform staff_add_worker_file(jsonb_build_object('person_id', w, 'kind', 'dbs', 'file_path', us || '/c.pdf')); o := o || E'\nFAIL 4'; exception when others then o := o || E'\nok 4 ' || sqlerrm; end;
  begin perform staff_add_worker_file(jsonb_build_object('person_id', w, 'kind', 'cv', 'file_path', 'someone/x.pdf')); o := o || E'\nFAIL 5'; exception when others then o := o || E'\nok 5 ' || sqlerrm; end;
  begin perform staff_add_worker_file(jsonb_build_object('person_id', w, 'kind', 'zzz', 'file_path', us || '/d.pdf')); o := o || E'\nFAIL 6'; exception when others then o := o || E'\nok 6 ' || sqlerrm; end;
  begin insert into worker_files (person_id, kind, file_path, file_name) values (w, 'cv', 'x', 'x'); o := o || E'\nFAIL 7 direct insert'; exception when others then o := o || E'\nok 7 ' || sqlerrm; end;
  execute 'reset role';
  perform set_config('request.jwt.claims', json_build_object('sub', uw, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  execute 'set local role authenticated';
  select count(*) into n from worker_files; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 8 the worker sees ' || n;
  begin perform staff_add_worker_file(jsonb_build_object('person_id', w, 'kind', 'cv', 'file_path', us || '/d.pdf')); o := o || E'\nFAIL 9'; exception when others then o := o || E'\nok 9 ' || sqlerrm; end;
  execute 'reset role';
  raise exception 'RESULTS %', o;
end $$;
