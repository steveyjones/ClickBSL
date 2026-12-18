-- Tests for supabase/migrations/e2e_fixes_2026_12_18.sql. Run as postgres AFTER the migration.
-- Everything happens inside one block that ends by raising RESULTS, so nothing is kept (bookings, messages, setting changes all roll back).
-- Each line of the result is "ok" or "FAIL" plus what was checked.
do $$
declare
  o text := ''; uid_alex uuid := gen_random_uuid(); uid_rich uuid := gen_random_uuid(); uid_sam uuid := gen_random_uuid();
  uid_org uuid := gen_random_uuid(); uid_steve uuid := gen_random_uuid();
  alex uuid; rich uuid; sam uuid; orgadm uuid; steve uuid; b1 uuid; b2 uuid; ref text; n int; j jsonb; ok boolean;
begin
  select id into alex from people where email = 'alex.tester.demo@example.com';
  select id into rich from people where id::text like 'a0b6ffa9%';
  select id into sam from people where id::text like '0a23c213%';
  select id into orgadm from people where id::text like '92060d31%';
  select id into steve from people where id::text like '8325e7da%';
  update people set auth_user_id = uid_alex where id = alex;
  update people set auth_user_id = uid_rich where id = rich;
  update people set auth_user_id = uid_sam where id = sam;
  update people set auth_user_id = uid_org where id = orgadm;
  update people set auth_user_id = uid_steve where id = steve;

  -- bookings for Sam: b1 confirmed tomorrow 10:00, b2 open offer at the same time
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform,
                        client_id, client_name, client_email, client_phone, interpreter_id, interpreters_needed)
  values ('E2EFIX-1', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date + 1, '10:00', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', '+447700900000', sam, 1)
  returning id into b1;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, platform,
                        client_id, client_name, client_email, client_phone, interpreters_needed)
  values ('E2EFIX-2', 'app', 'offered', 'remote', 'interpreter', 'other', current_date + 1, '10:30', 60, 'zoom', alex, 'Alex Tester', 'alex.tester.demo@example.com', '+447700900000', 1)
  returning id into b2;
  insert into booking_offers (booking_id, interpreter_id, status, token) values (b2, sam, 'sent', 'e2e-fix-token');

  ---------------- client: Alex ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_alex, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  execute 'set local role authenticated';
  begin
    insert into bookings (reference, source, status, service, client_id, interpreter_id, start_date, start_time, charge_total)
    values ('E2EFIX-X', 'app', 'confirmed', 'remote', alex, sam, current_date + 3, '09:00', 0);
    o := o || E'\nFAIL 1 client inserted a confirmed booking directly';
  exception when others then o := o || E'\nok 1 client direct insert refused: ' || sqlerrm; end;
  begin
    perform create_booking(jsonb_build_object('service','remote','start_date',current_date + 5,'start_time','10:00','duration_minutes',800));
    o := o || E'\nFAIL 10 13-hour app booking accepted';
  exception when others then o := o || E'\nok 10 13-hour app booking refused: ' || sqlerrm; end;
  begin
    perform create_booking(jsonb_build_object('service','onsite','start_date',current_date + 5,'start_time','10:00','duration_minutes',120));
    o := o || E'\nFAIL 10 in-person booking with no address accepted';
  exception when others then o := o || E'\nok 10 in-person with no address refused: ' || sqlerrm; end;
  begin
    ref := create_booking(jsonb_build_object('service','remote','start_date',current_date + 5,'start_time','10:00','duration_minutes',180,'platform','zoom'));
    select interpreters_needed into n from bookings where reference = ref;
    o := o || case when n = 2 then E'\nok 10 3-hour app booking needs 2 interpreters' else E'\nFAIL 10 3-hour app booking interpreters_needed=' || n end;
  exception when others then o := o || E'\nFAIL 10 3-hour app booking: ' || sqlerrm; end;
  begin
    select count(*) into n from app_settings where key in ('rate_card','directors','finance','messages','security');
    o := o || case when n = 0 then E'\nok 14 client cannot read rate card/directors/finance/messages/security' else E'\nFAIL 14 client read ' || n || ' private settings' end;
    select count(*) into n from app_settings where key in ('support','portal_blocks');
    o := o || case when n = 2 then E'\nok 14 client still reads support + portal_blocks' else E'\nFAIL 14 client reads ' || n || ' of support/portal_blocks' end;
  exception when others then o := o || E'\nFAIL 14 ' || sqlerrm; end;
  execute 'reset role';

  ---------------- interpreter: Sam ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_sam, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  execute 'set local role authenticated';
  begin
    perform submit_timesheet_v2(jsonb_build_object('booking_id', b1, 'worked_minutes', 60));
    o := o || E'\nFAIL 3 timesheet accepted for tomorrow''s session';
  exception when others then o := o || E'\nok 3 timesheet before session refused: ' || sqlerrm; end;
  begin
    select count(*) into n from bookings where id = b2;
    o := o || case when n = 0 then E'\nok 15 offered booking row not readable directly' else E'\nFAIL 15 interpreter can read offered booking row' end;
    j := my_offers();
    o := o || case when exists (select 1 from jsonb_array_elements(j) x where x->'booking'->>'reference' = 'E2EFIX-2' and not (x->'booking' ? 'client_email') and not (x->'booking' ? 'client_phone'))
      then E'\nok 15 my_offers shows the offer without client email/phone' else E'\nFAIL 15 my_offers: ' || left(j::text, 200) end;
  exception when others then o := o || E'\nFAIL 15 ' || sqlerrm; end;
  begin
    perform accept_offer('e2e-fix-token');
    o := o || E'\nFAIL 4 accepted an offer that clashes with a confirmed booking';
  exception when others then o := o || E'\nok 4 clashing offer refused: ' || sqlerrm; end;
  begin
    perform my_offers(alex);
    o := o || E'\nFAIL 15 interpreter read someone else''s offers';
  exception when others then o := o || E'\nok 15 my_offers for someone else refused'; end;
  execute 'reset role';

  ---------------- ops (not admin): Rich ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_rich, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';
  begin
    update people set roles = array(select distinct unnest(roles || '{finance,admin}'::person_role[])) where id = rich;
    o := o || E'\nFAIL 2 ops gave themselves finance/admin';
  exception when others then o := o || E'\nok 2 ops self-promotion refused: ' || sqlerrm; end;
  begin
    update people set email = 'someone.else@example.com' where id = steve;
    o := o || E'\nFAIL 2 ops changed an admin''s email';
  exception when others then o := o || E'\nok 2 ops changing a staff email refused: ' || sqlerrm; end;
  begin
    insert into people (first_name, email, roles) values ('E2E', 'e2e.fix.newstaff@example.com', '{ops}');
    o := o || E'\nFAIL 2 ops added a new ops person';
  exception when others then o := o || E'\nok 2 ops adding staff refused: ' || sqlerrm; end;
  begin
    update people set roles = array(select distinct unnest(roles || '{interpreter}'::person_role[])) where id = alex;
    o := o || E'\nok 2 ops can still add the interpreter role';
  exception when others then o := o || E'\nFAIL 2 ops adding interpreter role: ' || sqlerrm; end;
  begin
    update app_settings set value = '{"staff_mfa_required": false}' where key = 'security';
    o := o || E'\nFAIL 2 ops turned off staff two-step sign-in';
  exception when others then o := o || E'\nok 2 ops security change refused: ' || sqlerrm; end;
  begin
    update app_settings set value = '{}' where key = 'portal_blocks';
    o := o || E'\nFAIL 2 ops cleared portal_blocks';
  exception when others then o := o || E'\nok 2 ops portal_blocks change refused'; end;
  begin
    perform set_messages_settings('{"mode":"live"}');
    o := o || E'\nFAIL 2 ops switched messages live';
  exception when others then o := o || E'\nok 2 ops messages mode refused: ' || sqlerrm; end;
  begin
    update app_settings set value = jsonb_set(value, '{mode}', '"live"') where key = 'messages';
    o := o || E'\nFAIL 2 ops switched messages live directly';
  exception when others then o := o || E'\nok 2 ops direct messages mode refused'; end;
  begin
    perform set_messages_settings(jsonb_build_object('reminder_minutes', (select value->'reminder_minutes' from app_settings where key = 'messages')));
    o := o || E'\nok 2 ops can still edit reminder times';
  exception when others then o := o || E'\nFAIL 2 ops reminder times: ' || sqlerrm; end;
  begin
    select count(*) into n from messages;
    select count(*) into n from right_to_work_checks;
    o := o || E'\nok 7 staff can read messages and right to work checks';
  exception when others then o := o || E'\nFAIL 7 ' || sqlerrm; end;
  execute 'reset role';

  ---------------- admin: Steve ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_steve, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';
  begin
    update app_settings set value = value where key = 'portal_blocks';
    update app_settings set value = jsonb_set(value, '{mode}', '"test"') where key = 'messages';
    o := o || E'\nok 2 admin can still change admin settings';
  exception when others then o := o || E'\nFAIL 2 admin settings: ' || sqlerrm; end;
  execute 'reset role';

  ---------------- organisation admin: Steve Test (Northfield Housing Trust demo) ----------------
  perform set_config('request.jwt.claims', json_build_object('sub', uid_org, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  execute 'set local role authenticated';
  begin
    perform org_add_member('Alex', 'Tester', 'alex.tester.demo@example.com', null, false);
    o := o || E'\nFAIL 5 org admin pulled in an existing client';
  exception when others then o := o || E'\nok 5 existing client not pulled into org: ' || sqlerrm; end;
  begin
    perform org_add_member('E2E', 'Newmember', 'e2e.fix.member@example.com', null, false);
    o := o || E'\nok 5 org admin can still add a new member';
  exception when others then o := o || E'\nFAIL 5 new member: ' || sqlerrm; end;
  begin
    ref := org_create_booking(jsonb_build_object('service','remote','start_date',current_date + 6,'start_time','11:00','duration_minutes',60,'platform','teams',
             'deaf_person_name','E2E Person','interpreters_needed',9));
    select interpreters_needed into n from bookings where reference = ref;
    o := o || case when n <= 2 then E'\nok 11 org booking interpreters_needed capped at ' || n else E'\nFAIL 11 org booking interpreters_needed=' || n end;
  exception when others then o := o || E'\nFAIL 11 org booking: ' || sqlerrm; end;
  execute 'reset role';
  select count(*) into n from messages m join bookings b on b.id = m.booking_id where b.reference = ref and m.kind = 'requested' and m.role = 'booker';
  o := o || case when n = 1 then E'\nok 11 organisation booker gets "we''ve got your request"' else E'\nFAIL 11 booker ack count=' || n end;

  raise exception 'RESULTS:%', o;
end $$;
