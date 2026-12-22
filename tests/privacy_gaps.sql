-- Tests for privacy_gaps_2026_12_22.sql. Run as postgres after it. Made-up people only; the block ends by raising
-- RESULTS, so nothing is kept.
do $$
declare o text := ''; j jsonb; k jsonb; n int; bid uuid; tid uuid; c1 uuid; c2 uuid; inv uuid; run uuid; ids uuid[];
  org uuid := gen_random_uuid(); cl uuid := gen_random_uuid(); pro uuid := gen_random_uuid(); cow uuid := gen_random_uuid();
  adm uuid := gen_random_uuid(); stf uuid := gen_random_uuid(); u uuid; imp text := 'Imported from Positive Signs INV-12345-A. PS charged £123.45. 1 hr session billed as 3 hr (PS 3-hour minimum).';
begin
  perform set_config('app.from_crm', 'on', true); perform set_config('app.bypass_people_guard', 'on', true);
  insert into organisations (id, name) values (org, 'T Org');
  insert into people (id, auth_user_id, roles, first_name, email, organisation_id, org_admin, on_demand_online, professions) values
    (cl, cl, '{client}', 'Cl', 't-gap-cl@example.invalid', org, false, false, '{interpreter}'),
    (pro, pro, '{interpreter}', 'Pro', 't-gap-pro@example.invalid', null, false, true, '{interpreter}'),
    (cow, cow, '{interpreter}', 'Cow', 't-gap-cow@example.invalid', null, false, true, '{interpreter}'),
    (adm, adm, '{booker}', 'Adm', 't-gap-adm@example.invalid', org, true, false, '{interpreter}'),
    (stf, stf, '{ops,finance,admin}', 'Stf', 't-gap-stf@example.invalid', null, false, false, '{interpreter}');
  insert into funding_accounts (reference, holder_id, funding_type, status, services_allowed, minutes_remaining) values ('T-GAP-F', cl, 'subscription', 'active', '{on_demand}', 120);
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes, client_id, organisation_id, client_name, interpreter_id, coworker_id, notes)
    values ('T-GAP-1', 'app', 'confirmed', 'remote', 'interpreter', 'other', current_date - 1, '10:00', 60, cl, org, 'Cl', pro, cow, imp || E'\nRing the bell twice') returning id into bid;

  -- 1. timesheet figures
  perform set_config('request.jwt.claims', json_build_object('sub', pro, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  tid := submit_timesheet_v2(jsonb_build_object('booking_id', bid, 'start_time', '10:00', 'end_time', '11:00'));
  foreach u in array array[pro, cow, cl, adm, stf] loop
    perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
    execute 'set local role authenticated';
    select to_jsonb(t) into j from (select id, quote from timesheets where id = tid) t;
    select count(*) into n from timesheet_quotes where timesheet_id = tid;
    select to_jsonb(p) into k from my_timesheet_pay p where timesheet_id = tid;
    execute 'reset role';
    o := o || case when j->'quote' = 'null' and n = (u = stf)::int and (k is not null) = (u in (pro, stf)) then E'\nok' else E'\nFAIL' end
      || ' figures: ' || (select first_name from people where id = u) || ' full=' || n || ' own pay=' || coalesce(k->>'payout', 'none');
  end loop;

  -- notes
  foreach u in array array[pro, cow, cl, stf] loop
    perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated', 'aal', 'aal2')::text, true);
    execute 'set local role authenticated';
    select to_jsonb(b) into j from my_bookings b where b.id = bid;
    execute 'reset role';
    o := o || case when u in (pro, cow) and j->>'notes' = 'Ring the bell twice' or u in (cl, stf) and j->>'notes' ~ 'PS charged' then E'\nok' else E'\nFAIL' end || ' notes: ' || (select first_name from people where id = u);
  end loop;
  select count(*) into n from bookings where notes ~ 'PS charged' and private.notes_for_worker(notes) is not null and reference <> 'T-GAP-1';
  o := o || E'\ninfo real imported notes with other text left for workers: ' || n;
  select count(*) into n from bookings where notes !~ 'PS charged' and private.notes_for_worker(notes) is distinct from nullif(btrim(notes, E' \n\r\t'), '');
  o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' ordinary notes unchanged';

  -- approve, invoice, pay run
  perform set_config('request.jwt.claims', json_build_object('sub', stf, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  update timesheets set status = 'confirmed' where id = tid;
  perform approve_timesheet(bid);
  select quote into k from timesheet_quotes where timesheet_id = tid;
  o := o || case when (select status from timesheets where id = tid) = 'approved' and (k->>'charge')::numeric > 0 and (k->>'payout')::numeric > 0 then E'\nok' else E'\nFAIL' end || ' approve: charge ' || (k->>'charge') || ' pay ' || (k->>'payout');
  insert into invoices (payer_key, payer_kind, payer_name, status, period_start, period_end) values ('t-gap', 'person', 'T', 'draft', current_date - 1, current_date - 1) returning id into inv;
  update ledger_entries set invoice_id = inv, status = 'invoiced' where booking_id = bid and entry_type = 'charge';
  perform private.rebuild_invoice_lines(inv);
  select lines->0 into j from invoices where id = inv;
  o := o || case when (j->'quote'->>'charge') = (k->>'charge') and j->'quote' ? 'client_time' and j::text !~ 'pay_|payout|internal_cost|employed' then E'\nok' else E'\nFAIL' end || ' invoice line has the charge, not the pay';
  run := create_pay_run(current_date - 1, current_date - 1);
  select s.lines->0 into j from pay_statements s where s.pay_run_id = run and s.interpreter_id = pro;
  o := o || case when (j->'quote'->>'payout') = (k->>'payout') and j::text !~ 'client_|"charge"|internal_cost|customer' then E'\nok' else E'\nFAIL' end || ' pay statement line has the pay, not the charge';
  perform set_config('request.jwt.claims', json_build_object('sub', adm, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  execute 'set local role authenticated';
  select count(*) filter (where entry_type = 'interpreter_payout') * 10 + count(*) filter (where entry_type = 'charge') into n from ledger_entries where booking_id = bid;
  execute 'reset role';
  o := o || case when n = 1 then E'\nok' else E'\nFAIL' end || ' organisation sees the charge, not the payout (' || n || ')';

  -- 2. number to ring
  perform set_config('request.jwt.claims', json_build_object('sub', cl, 'role', 'authenticated')::text, true);
  c1 := request_call('call', null, 'interpreter', '020 7946 0123', 'My GP');
  foreach u in array array[pro, cow] loop
    perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';
    select to_jsonb(c) into j from calls c where id = c1;
    execute 'reset role';
    o := o || case when j->>'dial_label' = 'My GP' and j::text !~ '7946' then E'\nok' else E'\nFAIL' end || ' waiting call: label only';
  end loop;
  perform set_config('request.jwt.claims', json_build_object('sub', pro, 'role', 'authenticated')::text, true);
  perform accept_call(c1);
  foreach u in array array[pro, cl, cow] loop
    perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';
    select to_jsonb(c) into j from calls c where id = c1;
    execute 'reset role';
    o := o || case when (u = cow and j is null) or (u <> cow and j->>'dial_number' = '+442079460123') then E'\nok' else E'\nFAIL' end || ' after accepting: ' || (select first_name from people where id = u);
  end loop;
  perform set_config('request.jwt.claims', json_build_object('sub', pro, 'role', 'authenticated')::text, true);
  perform end_call(c1);
  perform set_config('request.jwt.claims', json_build_object('sub', cl, 'role', 'authenticated')::text, true);
  c2 := request_call('call', null, 'interpreter', '020 7946 0123', null);
  perform end_call(c2);
  o := o || case when (select status = 'cancelled' and dial_number is null from calls where id = c2) and not exists (select 1 from private.call_numbers where call_id in (c1, c2)) then E'\nok' else E'\nFAIL' end || ' cancelled call: number deleted';
  o := o || case when not has_table_privilege('anon', 'public.timesheet_quotes', 'select') and not has_table_privilege('anon', 'public.my_timesheet_pay', 'select')
    and not has_table_privilege('authenticated', 'private.call_numbers', 'select') and not has_table_privilege('authenticated', 'public.timesheet_quotes', 'insert,update,delete') then E'\nok' else E'\nFAIL' end || ' grants';
  raise exception 'RESULTS:%', o;
end $$;
