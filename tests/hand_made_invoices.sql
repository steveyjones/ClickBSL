-- Tests for supabase/migrations/hand_made_invoices.sql. Run as postgres after the migration, against demo records only
-- (Alex Tester with an Access to Work award it makes itself, and the demo organisation). Ends by raising RESULTS, so nothing is kept.
do $$
declare o text := ''; uf uuid := gen_random_uuid(); uo uuid := gen_random_uuid(); fin uuid; ops uuid; alex uuid; sam uuid; org uuid; card uuid; aw uuid;
  a uuid; b uuid; c uuid; la uuid; lb uuid; inv uuid; i2 uuid; ids uuid[]; r jsonb; i invoices; x numeric; y numeric; n int; m int; t text; d date := current_date - 5; sp jsonb;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into fin from people where 'finance' = any(roles) and first_name = 'Steve' limit 1;
  select id into ops from people where 'ops' = any(roles) and not roles && '{finance,admin}'::person_role[] limit 1;
  select id into alex from people where email = 'alex.tester.demo@example.com';
  select id into sam from people where first_name = 'Sam' and last_name like 'Reid%' limit 1;
  select id into org from organisations where name like '%(DEMO)%' limit 1;
  update people set auth_user_id = uf where id = fin; update people set auth_user_id = uo where id = ops;
  card := (select id from rate_cards where kind = 'customer' and status = 'active' and 'atw' = any(default_for) order by created_at limit 1);
  insert into funding_accounts (reference, holder_id, holder_name, funding_type, atw_reference, start_date, end_date, award_amount, amount_remaining, hourly_rate, out_of_hours_rate, manager_name, manager_email)
    values ('HM-FA', alex, 'Alex Tester', 'atw', 'HM-1', current_date - 60, current_date + 300, 5000, 5000, 52, 72, 'Mo', 'mo@example.com') returning id into aw;
  -- a and b: Access to Work sessions, done and priced. c: booked for tomorrow.
  insert into bookings (reference, source, status, service, support_type, start_date, start_time, duration_minutes, client_id, client_name, interpreter_id, funding_type, funding_id, rate_card_id)
    values ('HM-A', 'app', 'completed', 'onsite', 'interpreter', d, '14:00', 240, alex, 'Alex Tester', sam, 'atw', aw, card) returning id into a;
  insert into bookings (reference, source, status, service, support_type, start_date, start_time, duration_minutes, client_id, client_name, interpreter_id, funding_type, funding_id, rate_card_id)
    values ('HM-B', 'app', 'completed', 'remote', 'interpreter', d + 1, '10:00', 60, alex, 'Alex Tester', sam, 'atw', aw, card) returning id into b;
  insert into bookings (reference, source, status, service, support_type, start_date, start_time, duration_minutes, client_id, client_name, funding_type, funding_id, rate_card_id)
    values ('HM-C', 'app', 'requested', 'remote', 'interpreter', current_date + 1, '10:00', 60, alex, 'Alex Tester', 'atw', aw, card) returning id into c;
  insert into timesheets (booking_id, interpreter_id, start_time, end_time, worked_minutes, status) values (a, sam, '14:00', '18:00', 240, 'approved'), (b, sam, '10:00', '11:00', 60, 'approved');
  insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference) values ('HM-A-C1', 'charge', 'debit', 208, 240, d, 'posted', a, aw, 'HM-A') returning id into la;
  insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference) values ('HM-B-C1', 'charge', 'debit', 52, 60, d + 1, 'posted', b, aw, 'HM-B') returning id into lb;

  perform set_config('request.jwt.claims', json_build_object('sub', uo, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';
  begin perform save_invoice(jsonb_build_object('payer_type', 'org', 'payer_id', org, 'email', 'a@b.co', 'lines', '[{"text":"x","qty":1,"price":1}]'::jsonb)); o := o || E'\nFAIL 1 no finance access'; exception when others then o := o || E'\nok 1 ' || sqlerrm; end;
  select count(*) into n from invoice_edits; o := o || case when n = 0 then E'\nok' else E'\nFAIL' end || ' 2 history hidden from non-finance';
  execute 'reset role'; perform set_config('request.jwt.claims', json_build_object('sub', uf, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';

  -- an organisation, typed by hand: one line a session, no bookings behind it
  r := save_invoice(jsonb_build_object('payer_type', 'org', 'payer_id', org, 'email', 'accounts@example.com', 'po', '1013', 'notes', 'Thanks', 'confirm', true, 'lines', jsonb_build_array(
    jsonb_build_object('date', d, 'text', 'Education Week 1 – Sam', 'qty', 1, 'price', 320, 'unit', 'each'), jsonb_build_object('date', d, 'text', 'Education Week 1 – Jo', 'qty', 3, 'price', 45.5, 'unit', 'hours'),
    jsonb_build_object('text', 'Goodwill discount', 'qty', 1, 'price', -20, 'unit', 'each'))));
  inv := (r->>'id')::uuid; select * into i from invoices where id = inv;
  o := o || case when i.total = 436.5 and i.status = 'draft' and i.hand_made and i.payer_key = 'org:' || org and i.po_number = '1013' and i.period_start = d and jsonb_array_length(i.lines) = 3 then E'\nok' else E'\nFAIL' end || ' 3 created ' || coalesce(i.total::text, r::text);
  select count(*), sum(case when direction = 'credit' then -amount else amount end) into n, x from ledger_entries where invoice_id = inv; o := o || case when n = 2 and x = 436.5 then E'\nok' else E'\nFAIL' end || ' 4 ledger ' || n || ' entries, ' || x;
  begin perform save_invoice(jsonb_build_object('id', inv, 'email', 'accounts@example.com', 'lines', i.lines)); o := o || E'\nFAIL 5 stale copy saved'; exception when others then o := o || E'\nok 5 ' || sqlerrm; end;
  r := save_invoice(jsonb_build_object('id', inv, 'seen', i.edited_at, 'email', 'accounts@example.com', 'lines', jsonb_build_array(i.lines->0, jsonb_set(i.lines->1, '{price}', '50')))); select * into i from invoices where id = inv;
  select count(*), sum(amount) into n, x from ledger_entries where invoice_id = inv and status = 'invoiced'; select count(*) into m from ledger_entries where reference like 'HAND-' || left(inv::text, 8) || '%' and status = 'void';
  o := o || case when i.total = 470 and x = 470 and n = 1 and m = 2 then E'\nok' else E'\nFAIL' end || ' 6 changed to ' || i.total || ', ledger ' || x || ', cancelled ' || m;
  r := save_invoice(jsonb_build_object('payer_type', 'org', 'payer_id', org, 'email', 'accounts@example.com', 'lines', jsonb_build_array(jsonb_build_object('date', d, 'text', 'Again', 'qty', 1, 'price', 5))));
  o := o || case when r::text like '%already has a line typed by hand%' then E'\nok' else E'\nFAIL' end || ' 7 ' || r::text;

  -- double billing, Access to Work: one waiting, one booked ahead, one at the wrong rate
  r := save_invoice(jsonb_build_object('payer_type', 'fund', 'payer_id', aw, 'email', 'alex@example.com', 'lines', jsonb_build_array(jsonb_build_object('date', d, 'text', 'BSL', 'qty', 4, 'price', 52, 'unit', 'hours'), jsonb_build_object('date', current_date + 1, 'text', 'BSL', 'qty', 1, 'price', 55, 'unit', 'hours'))));
  o := o || case when r::text like '%HM-A%waiting%' and r::text like '%HM-C%by itself%' and r::text like '%55.00 an hour%' and not r ? 'id' then E'\nok' else E'\nFAIL' end || ' 8 ' || r::text;
  -- the normal run makes an invoice of a and b; then a's last hour is split off at the out-of-hours rate
  ids := create_invoices(current_date, array['fund:' || aw]); inv := ids[1]; select * into i from invoices where id = inv;
  o := o || case when i.total = 260 then E'\nok' else E'\nFAIL' end || ' 9 normal run ' || i.total;
  begin perform save_invoice(jsonb_build_object('id', inv, 'email', 'alex@example.com', 'lines', jsonb_build_array(jsonb_build_object('ledger_id', la)))); o := o || E'\nFAIL 10 no reason'; exception when others then o := o || E'\nok 10 ' || sqlerrm; end;
  sp := jsonb_build_array(jsonb_build_object('ledger_id', la, 'edited', true, 'text', 'BSL interpreter – Sam', 'qty', 3, 'price', 52, 'unit', 'hours'),
    jsonb_build_object('date', d, 'text', 'BSL interpreter – Sam (out of hours)', 'qty', 1, 'price', 72, 'unit', 'hours'), jsonb_build_object('ledger_id', lb));
  r := save_invoice(jsonb_build_object('id', inv, 'email', 'alex@example.com', 'reason', '5pm to 6pm is out of hours', 'lines', sp));
  select * into i from invoices where id = inv; select amount_used, minutes_used into x, n from funding_accounts where id = aw;
  o := o || case when i.total = 280 and x = 280 and n = 300 and i.check_issues = '[]' then E'\nok' else E'\nFAIL' end || ' 11 split: ' || i.total || ', award used ' || x || ', ' || n || ' min, checks ' || i.check_issues || ' ' || r::text;
  select amount into x from ledger_entries where id = la; o := o || case when x = 208 then E'\nok' else E'\nFAIL' end || ' 12 the session''s own charge is untouched';
  o := o || case when i.lines->2 ? 'quote' and not i.lines->2 ? 'text' and (i.lines->0->>'was')::numeric = 208 then E'\nok' else E'\nFAIL' end || ' 13 an unchanged session keeps its layout';
  select count(*) into m from ledger_entries where funding_id = aw;
  perform save_invoice(jsonb_build_object('id', inv, 'seen', i.edited_at, 'email', 'new@example.com', 'lines', sp));
  select count(*) into n from ledger_entries where funding_id = aw; select * into i from invoices where id = inv;
  o := o || case when n = m and i.payer_email = 'new@example.com' then E'\nok' else E'\nFAIL' end || ' 14 only the email changed: no reason needed, ledger rows ' || m || ' then ' || n;
  perform save_invoice(jsonb_build_object('id', inv, 'seen', i.edited_at, 'email', 'new@example.com', 'reason', 'query on that one', 'lines', jsonb_build_array(jsonb_build_object('ledger_id', la))));
  select * into i from invoices where id = inv; select status::text into t from bookings where id = b; select amount_used into x from funding_accounts where id = aw; select count(*) into n from jsonb_array_elements(finance_uninvoiced(null)) e where e->>'reference' = 'HM-B';
  o := o || case when i.total = 208 and t = 'completed' and n = 1 and x = 260 then E'\nok' else E'\nFAIL' end || ' 15 session taken off, total ' || i.total || ', booking ' || t || ', used ' || x;
  begin perform save_invoice(jsonb_build_object('payer_type', 'org', 'payer_id', org, 'email', 'a@b.co', 'lines', jsonb_build_array(jsonb_build_object('ledger_id', lb)))); o := o || E'\nFAIL 16 billed to the wrong payer'; exception when others then o := o || E'\nok 16 ' || sqlerrm; end;
  begin perform save_invoice(jsonb_build_object('payer_type', 'fund', 'payer_id', aw, 'email', 'a@b.co', 'lines', jsonb_build_array(jsonb_build_object('ledger_id', la)))); o := o || E'\nFAIL 17 billed twice'; exception when others then o := o || E'\nok 17 ' || sqlerrm; end;
  -- b billed by a typed line (saved anyway), then the normal run bills it too: the check holds it
  r := save_invoice(jsonb_build_object('payer_type', 'fund', 'payer_id', aw, 'email', 'a@b.co', 'confirm', true, 'lines', jsonb_build_array(jsonb_build_object('date', d + 1, 'text', 'BSL', 'qty', 1, 'price', 52, 'unit', 'hours')))); i2 := (r->>'id')::uuid;
  ids := create_invoices(current_date, array['fund:' || aw]); select check_issues::text into t from invoices where id = ids[1];
  o := o || case when t like '%typed by hand: HM-B%' then E'\nok' else E'\nFAIL' end || ' 18 held: ' || t;
  -- voiding: typed lines are cancelled, sessions go back at their own price
  perform void_invoice(i2); select count(*) into n from ledger_entries where reference like 'HAND-' || left(i2::text, 8) || '%' and status <> 'void'; select amount_used into x from funding_accounts where id = aw;
  o := o || case when n = 0 and x = 260 then E'\nok' else E'\nFAIL' end || ' 19 hand-made one voided, award used ' || x;
  select * into i from invoices where id = inv;
  perform save_invoice(jsonb_build_object('id', inv, 'seen', i.edited_at, 'email', 'new@example.com', 'reason', 'half price agreed', 'lines', jsonb_build_array(jsonb_build_object('ledger_id', la, 'edited', true, 'text', 'x', 'qty', 1, 'price', 104, 'unit', 'each'))));
  select amount_used into y from funding_accounts where id = aw; perform void_invoice(inv); select amount_used into x from funding_accounts where id = aw;
  select sum((e->>'amount')::numeric) into n from jsonb_array_elements(finance_uninvoiced(null)) e where e->>'reference' = 'HM-A';
  o := o || case when y = 156 and x = 260 and n = 208 then E'\nok' else E'\nFAIL' end || ' 20 price cut then voided: ' || y || ' then ' || x || ', ready again at ' || n;
  -- locked once sent, and bad input
  execute 'reset role'; update invoices set status = 'sent' where id = ids[1]; execute 'set local role authenticated';
  begin perform save_invoice(jsonb_build_object('id', ids[1], 'email', 'a@b.co', 'reason', 'too late now', 'lines', jsonb_build_array(jsonb_build_object('ledger_id', lb)))); o := o || E'\nFAIL 21 sent invoice changed'; exception when others then o := o || E'\nok 21 ' || sqlerrm; end;
  begin perform save_invoice(jsonb_build_object('payer_type', 'org', 'payer_id', org, 'email', 'a@b.co', 'lines', '[{"text":"x","qty":1,"price":-5}]'::jsonb)); o := o || E'\nFAIL 22'; exception when others then o := o || E'\nok 22 ' || sqlerrm; end;
  begin perform save_invoice(jsonb_build_object('payer_type', 'org', 'payer_id', org, 'email', 'nope', 'lines', '[{"text":"x","qty":1,"price":5}]'::jsonb)); o := o || E'\nFAIL 23'; exception when others then o := o || E'\nok 23 ' || sqlerrm; end;
  begin perform save_invoice(jsonb_build_object('payer_type', 'org', 'payer_id', org, 'email', 'a@b.co', 'lines', '[{"text":"","qty":1,"price":5}]'::jsonb)); o := o || E'\nFAIL 24'; exception when others then o := o || E'\nok 24 ' || sqlerrm; end;
  r := save_invoice(jsonb_build_object('payer_type', 'person', 'payer_id', alex, 'email', 'alex@example.com', 'lines', '[{"text":"Training talk","qty":1,"price":90}]'::jsonb)); select payer_kind || ' ' || payer_name || ' ' || total into t from invoices where id = (r->>'id')::uuid;
  o := o || case when t like 'client Alex%90.00' then E'\nok' else E'\nFAIL' end || ' 25 ' || coalesce(t, r::text);
  select count(*) into n from invoice_edits where invoice_id = inv; o := o || case when n = 4 then E'\nok' else E'\nFAIL' end || ' 26 history rows ' || n;
  -- one built by hand in the CRM (no ledger behind its lines) can't be changed here
  execute 'reset role'; insert into invoices (payer_key, payer_kind, payer_name, period_start, period_end, lines) values ('org:' || org, 'organisation', 'Demo', d, d, '[{"date":"2026-12-01","amount":5}]') returning id into inv; execute 'set local role authenticated';
  begin perform save_invoice(jsonb_build_object('id', inv, 'email', 'a@b.co', 'reason', 'just trying', 'lines', '[{"text":"x","qty":1,"price":5}]'::jsonb)); o := o || E'\nFAIL 27'; exception when others then o := o || E'\nok 27 ' || sqlerrm; end;
  raise exception 'RESULTS:%', o;
end $$;
