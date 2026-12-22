-- CSW professional type checks. Run in the SQL editor: everything rolls back (the block ends by raising ROLLBACK with the results).
-- Expected: interpreter-only person blocked from a CSW offer; CSW accepts despite an expired NRCPD;
-- an interpreter can't take a CSW on-demand call; a CSW can.
do $$
declare i uuid; c uuid; b uuid; t text; r text := ''; u1 uuid := gen_random_uuid(); u2 uuid := gen_random_uuid(); u3 uuid := gen_random_uuid(); call1 uuid;
begin
  perform set_config('app.bypass_people_guard','on',true);
  insert into people (roles, first_name, email, auth_user_id) values ('{interpreter}','TestInterp','t-interp@example.invalid', u1) returning id into i;
  insert into people (roles, first_name, email, professions, nrcpd_expiry, auth_user_id) values ('{interpreter}','TestCSW','t-csw@example.invalid','{csw}', current_date - 10, u2) returning id into c;
  insert into people (roles, first_name, email, auth_user_id) values ('{client,admin}','TestClient','t-client@example.invalid', u3);
  r := r || 'new interpreter defaults to ' || (select professions::text from people where id=i) || E'\n';
  insert into bookings (reference, service, support_type, start_date, starts_at, duration_minutes, status) values ('CBSL-TEST-CSW1','onsite','csw', current_date+7, now()+interval '7 days', 120, 'requested') returning id into b;
  begin insert into booking_offers (booking_id, interpreter_id) values (b, i); r := r || 'FAIL interpreter got CSW offer' || E'\n';
  exception when others then r := r || 'ok: ' || sqlerrm || E'\n'; end;
  insert into booking_offers (booking_id, interpreter_id) values (b, c) returning token into t;
  perform accept_offer(t);
  r := r || 'ok: CSW accepted, booking ' || (select status::text from bookings where id=b) || E'\n';
  perform set_config('request.jwt.claims', json_build_object('sub', u3, 'role','authenticated')::text, true);
  call1 := request_call('read_write', null, 'csw');
  perform set_config('request.jwt.claims', json_build_object('sub', u1, 'role','authenticated')::text, true);
  begin perform accept_call(call1); r := r || 'FAIL interpreter took CSW call' || E'\n'; exception when others then r := r || 'ok: ' || sqlerrm || E'\n'; end;
  perform set_config('request.jwt.claims', json_build_object('sub', u2, 'role','authenticated')::text, true);
  perform accept_call(call1); r := r || 'ok: CSW took the call' || E'\n';
  raise exception 'ROLLBACK%', E'\n' || r;
end $$;
