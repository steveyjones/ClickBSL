-- Right to work and the TSLI -> RSLI upgrade (migration right_to_work_rsli_upgrade.sql).
-- Run in the SQL editor after the migration: everything rolls back (the block ends by raising ROLLBACK with the results).
-- Expected: every line starts with "ok".
do $$
declare ts uuid; rs uuid; adm uuid; did uuid; p people; c right_to_work_checks; n int; r text := '';
        ua uuid := gen_random_uuid(); ut uuid := gen_random_uuid(); ur uuid := gen_random_uuid();
        staff text; tsli text; rsli text;
begin
  perform set_config('app.bypass_people_guard', 'on', true);
  insert into people (roles, first_name, email, interpreter_level, nrcpd_expiry, auth_user_id) values ('{interpreter}', 'TestTSLI', 't-tsli@example.invalid', 'TSLI', current_date + 100, ut) returning id into ts;
  insert into people (roles, first_name, email, interpreter_level, auth_user_id) values ('{interpreter}', 'TestRSLI', 't-rsli@example.invalid', 'RSLI', ur) returning id into rs;
  insert into people (roles, first_name, email, auth_user_id) values ('{client,admin}', 'TestAdmin', 't-admin@example.invalid', ua) returning id into adm;
  perform set_config('app.bypass_people_guard', 'off', true);
  insert into storage.objects (bucket_id, name) values ('compliance', ua || '/rtw-test.pdf'), ('compliance', ut || '/badge.pdf'), ('compliance', ut || '/visa.pdf'), ('compliance', ur || '/badge.pdf');
  staff := json_build_object('sub', ua, 'role', 'authenticated', 'aal', 'aal2')::text;
  tsli := json_build_object('sub', ut, 'role', 'authenticated', 'aal', 'aal1')::text;
  rsli := json_build_object('sub', ur, 'role', 'authenticated', 'aal', 'aal1')::text;

  -- staff record a share-code check with an end date
  perform set_config('request.jwt.claims', staff, true);
  begin perform record_right_to_work(jsonb_build_object('person_id', ts, 'doc_type', 'share_code', 'share_code', 'W12 34X 5YZ', 'file_path', ua || '/rtw-test.pdf'));
    r := r || 'FAIL share code saved without an end date' || E'\n';
  exception when others then r := r || 'ok: ' || sqlerrm || E'\n'; end;
  perform record_right_to_work(jsonb_build_object('person_id', ts, 'doc_type', 'share_code', 'share_code', 'w12 34x 5yz', 'expiry', current_date + 20, 'file_path', ua || '/rtw-test.pdf', 'file_name', 'check.pdf'));
  select * into p from people where id = ts; select * into c from right_to_work_checks where person_id = ts;
  r := r || case when p.rtw_checked_on = current_date and p.rtw_expiry = current_date + 20 and c.checked_by = adm and c.share_code = 'W12 34X 5YZ'
    then 'ok: check recorded with who, when and the end date' else 'FAIL check not recorded' end || E'\n';

  -- an expired right to work blocks the session; reminders are planned before it ends
  r := r || case when private.compliance_block(ts, current_date + 30, 'interpreter') like 'Right to work%' then 'ok: blocked after it ends' else 'FAIL not blocked' end || E'\n';
  r := r || case when private.compliance_block(ts, current_date + 5, 'interpreter') is null then 'ok: not blocked before it ends' else 'FAIL blocked too early' end || E'\n';
  perform private.plan_document_reminders();
  select count(*) into n from messages where person_id = ts and kind = 'document' and detail->>'doc' = 'rtw';
  r := r || case when n = 1 then 'ok: right-to-work reminder planned' else 'FAIL reminders: ' || n end || E'\n';

  -- the interpreter can't change their own right-to-work dates
  perform set_config('request.jwt.claims', tsli, true);
  begin update people set rtw_expiry = current_date + 900 where id = ts; r := r || 'FAIL interpreter changed their own right to work' || E'\n';
  exception when others then r := r || 'ok: interpreter can''t change it (' || sqlerrm || ')' || E'\n'; end;

  -- TSLI sends a new NRCPD badge; staff accept it and they become an RSLI
  did := submit_compliance_document(jsonb_build_object('kind', 'rsli', 'number', '12345', 'expiry', current_date + 365, 'file_path', ut || '/badge.pdf', 'file_name', 'badge.pdf'));
  perform submit_compliance_document(jsonb_build_object('kind', 'rtw', 'expiry', current_date + 700, 'file_path', ut || '/visa.pdf', 'file_name', 'visa.pdf'));
  begin perform submit_compliance_document(jsonb_build_object('kind', 'rsli', 'expiry', current_date + 365, 'file_path', ut || '/badge.pdf'));
    r := r || 'FAIL second RSLI badge accepted while one is waiting' || E'\n';
  exception when others then r := r || 'ok: ' || sqlerrm || E'\n'; end;
  perform set_config('request.jwt.claims', rsli, true);
  begin perform submit_compliance_document(jsonb_build_object('kind', 'rsli', 'expiry', current_date + 365, 'file_path', ur || '/badge.pdf'));
    r := r || 'FAIL an RSLI could send an RSLI badge' || E'\n';
  exception when others then r := r || 'ok: ' || sqlerrm || E'\n'; end;
  perform set_config('request.jwt.claims', staff, true);
  perform decide_compliance_document(did, true, null);
  select * into p from people where id = ts;
  r := r || case when p.interpreter_level = 'RSLI' and p.nrcpd_number = '12345' and p.nrcpd_expiry = current_date + 365
      and (select decided_by from compliance_documents where id = did) = adm
    then 'ok: badge accepted, now RSLI, NRCPD updated, decision recorded' else 'FAIL upgrade: ' || coalesce(p.interpreter_level, '-') end || E'\n';

  -- a renewed right-to-work document, once accepted, is a new check
  perform decide_compliance_document((select id from compliance_documents where person_id = ts and kind = 'rtw'), true, null);
  select * into p from people where id = ts;
  select count(*) into n from right_to_work_checks where person_id = ts and document_id is not null;
  r := r || case when p.rtw_expiry = current_date + 700 and n = 1 then 'ok: renewed right to work accepted and recorded' else 'FAIL renewal' end || E'\n';

  raise exception 'ROLLBACK%', E'\n' || r;
end $$;
