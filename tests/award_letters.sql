-- Tests for supabase/migrations/award_letters.sql. Run as postgres after the migration, against demo records only
-- (Alex Tester, with an award it makes itself). Ends by raising RESULTS, so nothing is kept.
-- The files themselves (upload, fetch, public link) go through the storage service, so check those in the dashboard with a made-up letter.
do $$
declare o text := ''; uf uuid := gen_random_uuid(); uo uuid := gen_random_uuid(); ua uuid := gen_random_uuid(); fin uuid; ops uuid; alex uuid; aw uuid; l uuid; path text; r jsonb; n int; who text; u uuid; a text;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into fin from people where 'finance' = any(roles) and first_name in ('Steve', 'Fin') limit 1;
  select id into ops from people where 'ops' = any(roles) and not roles && '{finance,admin}'::person_role[] limit 1;
  select id into alex from people where email = 'alex.tester.demo@example.com';
  update people set auth_user_id = uf where id = fin; update people set auth_user_id = uo where id = ops; update people set auth_user_id = ua where id = alex;
  insert into funding_accounts (reference, holder_id, holder_name, funding_type) values ('ALS-1', alex, 'Alex Tester', 'atw') returning id into aw;
  path := uf || '/test.pdf';

  perform set_config('request.jwt.claims', json_build_object('sub', uf, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';
  begin perform add_award_letter(jsonb_build_object('funding_id', aw, 'letter_date', current_date, 'file_path', path)); o := o || E'\nFAIL 1'; exception when others then o := o || E'\nok 1 no file: ' || sqlerrm; end;
  insert into storage.objects (bucket_id, name) values ('award-letters', path);
  l := add_award_letter(jsonb_build_object('funding_id', aw, 'letter_date', current_date - 5, 'file_path', path, 'file_name', 'test.pdf'));
  select count(*) into n from award_letters where id = l; o := o || case when n = 1 then E'\nok' else E'\nFAIL' end || ' 2 finance adds and sees a letter';
  select count(*) into n from storage.objects where bucket_id = 'award-letters' and name = path; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 3 the file can''t be fetched before Open is recorded';
  r := open_award_letter(l);
  select count(*) into n from storage.objects where bucket_id = 'award-letters' and name = path; o := o || case when n = 1 and r->>'file_path' = path then E'\nok' else E'\nFAIL' end || ' 4 it can be after';
  select count(*) into n from award_letter_log where letter_id = l and by_id = fin; o := o || case when n = 2 then E'\nok' else E'\nFAIL' end || ' 5 added and opened are both recorded';
  begin delete from award_letter_log where letter_id = l; o := o || E'\nFAIL 6'; exception when others then o := o || E'\nok 6 the record can''t be cleared: ' || sqlerrm; end;
  begin update award_letters set letter_date = null where id = l; o := o || E'\nFAIL 7'; exception when others then o := o || E'\nok 7 a letter can''t be edited: ' || sqlerrm; end;
  begin perform add_award_letter(jsonb_build_object('funding_id', aw, 'letter_date', current_date + 1, 'file_path', path)); o := o || E'\nFAIL 8'; exception when others then o := o || E'\nok 8 ' || sqlerrm; end;
  execute 'reset role';

  for who, u, a in values ('bookings staff', uo, 'aal2'), ('the client whose award it is', ua, 'aal2'), ('finance without the authenticator step', uf, 'aal1') loop
    perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', a)::text, true); execute 'set local role authenticated';
    select (select count(*) from award_letters) + (select count(*) from award_letter_log) + (select count(*) from storage.objects where bucket_id = 'award-letters') into n;
    o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 9 nothing to see: ' || who;
    begin perform open_award_letter(l); o := o || E'\nFAIL 10 ' || who; exception when others then o := o || E'\nok 10 can''t open: ' || who; end;
    begin insert into storage.objects (bucket_id, name) values ('award-letters', u || '/x.pdf'); o := o || E'\nFAIL 11 ' || who; exception when others then o := o || E'\nok 11 can''t upload: ' || who; end;
    execute 'reset role';
  end loop;
  update award_letter_log set at = now() - interval '3 minutes' where letter_id = l;
  perform set_config('request.jwt.claims', json_build_object('sub', uf, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';
  select count(*) into n from storage.objects where bucket_id = 'award-letters' and name = path; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 12 opening runs out after two minutes';
  execute 'reset role';
  begin delete from funding_accounts where id = aw; o := o || E'\nFAIL 13'; exception when others then o := o || E'\nok 13 an award with letters can''t be deleted'; end;
  o := o || case when not has_table_privilege('anon', 'public.award_letters', 'select') and not has_function_privilege('anon', 'public.open_award_letter(uuid)', 'execute') and not (select public from storage.buckets where id = 'award-letters') then E'\nok' else E'\nFAIL' end || ' 14 not open to the public';
  raise exception 'RESULTS%', o;
end $$;
