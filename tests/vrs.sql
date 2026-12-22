-- Video relay (VRS) checks. Run in the SQL editor after vrs_phone_calls.sql: everything rolls back
-- (the block ends by raising ROLLBACK with the results).
-- Expected: numbers tidied to E.164; 999/112, premium and non-UK numbers refused; a Call carries the number;
-- only a Call can; ending the call closes the phone leg, counts phone minutes and labels the ledger line.
do $$
declare r text := ''; u1 uuid := gen_random_uuid(); u2 uuid := gen_random_uuid(); cl uuid; it uuid; fid uuid; c1 uuid; n text; x calls;
begin
  perform set_config('app.bypass_people_guard','on',true);
  insert into people (roles, first_name, last_name, email, auth_user_id) values ('{client}','Vrs','Client','t-vrs-client@example.invalid', u1) returning id into cl;
  insert into people (roles, first_name, email, auth_user_id) values ('{interpreter}','VrsInterp','t-vrs-interp@example.invalid', u2) returning id into it;
  insert into funding_accounts (reference, holder_id, funding_type, status, services_allowed, minutes_remaining)
    values ('TEST-VRS-1', cl, 'subscription', 'active', '{on_demand}', 120) returning id into fid;

  foreach n in array array['020 7946 0123', '07700 900123', '+44 (0)20 7946 0123', '0044 20 7946 0123'] loop
    begin r := r || 'ok: ' || n || ' -> ' || vrs_normalise_number(replace(n, '(0)', '')) || E'\n';
    exception when others then r := r || 'FAIL ' || n || ': ' || sqlerrm || E'\n'; end;
  end loop;
  foreach n in array array['999', '112', '+44999', '09065 123456', '118 118', '+1 650 555 1212', 'abc'] loop
    begin perform vrs_normalise_number(n); r := r || 'FAIL allowed ' || n || E'\n';
    exception when others then r := r || 'ok refused ' || n || ': ' || sqlerrm || E'\n'; end;
  end loop;

  perform set_config('request.jwt.claims', json_build_object('sub', u1, 'role','authenticated')::text, true);
  begin perform request_call('meet', null, 'interpreter', '020 7946 0123', null); r := r || 'FAIL Meet took a number' || E'\n';
  exception when others then r := r || 'ok: ' || sqlerrm || E'\n'; end;
  c1 := request_call('call', null, 'interpreter', '020 7946 0123', 'My GP');
  select * into x from calls where id = c1;
  -- The number is kept off the call until an interpreter takes it (privacy_gaps_2026_12_22.sql).
  r := r || 'call queued with number hidden=' || (x.dial_number is null) || ' / ' || x.dial_label || ' funding ok=' || (x.funding_id = fid) || E'\n';

  perform set_config('request.jwt.claims', json_build_object('sub', u2, 'role','authenticated')::text, true);
  perform accept_call(c1);
  -- What vrs-dial does in test mode, then pretend 3 minutes passed.
  update calls set dial_status = 'answered', dial_test = true, dial_ref = 'test-x', dial_started_at = now() - interval '3 min',
    dial_answered_at = now() - interval '3 min', started_at = now() - interval '4 min' where id = c1;
  r := r || 'end_call billed ' || end_call(c1) || ' min' || E'\n';
  select * into x from calls where id = c1;
  r := r || 'phone leg ' || x.dial_status || ', phone_minutes ' || coalesce(x.phone_minutes::text, 'null') || E'\n';
  r := r || 'ledger: ' || (select description from ledger_entries where reference = 'LE-CALL-' || left(c1::text, 8)) || E'\n';
  raise exception 'ROLLBACK%', E'\n' || r;
end $$;
