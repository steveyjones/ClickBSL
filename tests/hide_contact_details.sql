-- Tests for hide_contact_details_1_add.sql and _2_lock.sql. Run as postgres after both. Made-up people only; the block ends by raising
-- RESULTS, so nothing is kept.
do $$
declare o text := ''; j jsonb; n int; bid uuid;
  org uuid := gen_random_uuid(); cl uuid := gen_random_uuid(); pro uuid := gen_random_uuid(); cow uuid := gen_random_uuid();
  adm uuid := gen_random_uuid(); stf uuid := gen_random_uuid(); oth uuid := gen_random_uuid(); u uuid;
begin
  perform set_config('app.from_crm', 'on', true);
  insert into organisations (id, name) values (org, 'T Org');
  insert into people (id, auth_user_id, roles, first_name, email, organisation_id, org_admin) values
    (cl, cl, '{client}', 'Cl', 't-hide-cl@example.invalid', org, false), (pro, pro, '{interpreter}', 'Pro', 't-hide-pro@example.invalid', null, false),
    (cow, cow, '{interpreter}', 'Cow', 't-hide-cow@example.invalid', null, false), (adm, adm, '{booker}', 'Adm', 't-hide-adm@example.invalid', org, true),
    (stf, stf, '{ops}', 'Stf', 't-hide-stf@example.invalid', null, false), (oth, oth, '{client,interpreter}', 'Oth', 't-hide-oth@example.invalid', null, false);
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, client_id, organisation_id, client_name, client_email, client_phone,
      invoice_email, charge_total, interpreter_id, coworker_id, interpreter_email)
    values ('T-HIDE-1', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date + 1, '10:00', 60, cl, org, 'Cl', 't-hide-cl@example.invalid', '+447700900000',
      't-hide-inv@example.invalid', 99, pro, cow, 't-hide-pro@example.invalid') returning id into bid;
  foreach u in array array[pro, cow, cl, adm, stf, oth] loop
    perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
    execute 'set local role authenticated';
    select to_jsonb(b) into j from my_bookings b where b.id = bid;
    select count(*) into n from bookings where id = bid;
    execute 'reset role';
    if u in (pro, cow) then
      o := o || case when j->>'client_name' = 'Cl' and j::text not like '%example.invalid%' and j->>'client_phone' is null and j->>'charge_total' is null then E'\nok' else E'\nFAIL' end || ' interpreter/co-worker sees the job, no contact details or charge';
    elsif u in (cl, adm) then
      o := o || case when j->>'client_email' is not null and j->>'charge_total' = '99.00' and not j ? 'interpreter_email' then E'\nok' else E'\nFAIL' end || ' client/organisation sees own details, not the interpreter''s email';
    elsif u = stf then
      o := o || case when j->>'client_email' is not null then E'\nok' else E'\nFAIL' end || ' staff see everything';
    else
      o := o || case when j is null then E'\nok' else E'\nFAIL' end || ' someone else sees nothing';
    end if;
    o := o || case when n = (case when u = stf then 1 else 0 end) then E'\nok' else E'\nFAIL' end || ' bookings table itself: ' || n || ' row(s)';
  end loop;
  o := o || case when not has_table_privilege('anon', 'public.my_bookings', 'select') and not has_function_privilege('authenticated', 'public.job_key_ok(text)', 'execute') then E'\nok' else E'\nFAIL' end || ' not open to signed-out visitors; job key can''t be tested by users';
  o := o || case when public.job_key_ok((select key from private.job_key)) and not public.job_key_ok('') and not public.job_key_ok(null) then E'\nok' else E'\nFAIL' end || ' job key check';
  o := o || case when pg_get_functiondef('private.call_fn(text,jsonb)'::regprocedure) ~ 'x-job-key' then E'\nok' else E'\nFAIL' end || ' call_fn sends the key';
  raise exception 'RESULTS:%', o;
end $$;
