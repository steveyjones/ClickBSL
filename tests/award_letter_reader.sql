-- Tests for supabase/migrations/award_letter_reader.sql. Run as postgres after the migration, against demo records only
-- (Alex Tester, with awards it makes itself). Ends by raising RESULTS, so nothing is kept.
do $$
declare o text := ''; uf uuid := gen_random_uuid(); uo uuid := gen_random_uuid(); fin uuid; ops uuid; alex uuid; aw uuid; pend uuid; nw uuid; r jsonb; f funding_accounts; n int; h settings_history;
begin
  perform set_config('app.from_crm', 'on', true);
  select id into fin from people where 'finance' = any(roles) and first_name = 'Steve' limit 1;
  select id into ops from people where 'ops' = any(roles) and not roles && '{finance,admin}'::person_role[] limit 1;
  select id into alex from people where email = 'alex.tester.demo@example.com';
  update people set auth_user_id = uf where id = fin; update people set auth_user_id = uo where id = ops;
  insert into funding_accounts (reference, holder_id, holder_name, funding_type, atw_reference, start_date, end_date, award_amount, amount_remaining, hourly_rate, manager_name, manager_email)
    values ('AL-1', alex, 'Alex Tester', 'atw', 'AL-REF', current_date - 340, current_date + 20, 5000, 5000, 52, 'Mo', 'mo@example.com') returning id into aw;
  insert into funding_accounts (reference, holder_id, holder_name, funding_type, status) values ('AL-2', alex, 'Alex Tester', 'atw', 'pending') returning id into pend;
  insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, funding_id) values ('AL-1-C', 'charge', 'debit', 1000, 600, current_date - 30, 'posted', aw);

  perform set_config('request.jwt.claims', json_build_object('sub', uo, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';
  o := o || case when not can_read_award_letters() then E'\nok' else E'\nFAIL' end || ' 1 bookings staff can''t open the reader';
  begin perform save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', aw, 'fields', '{"hourly_rate":"60"}'::jsonb)); o := o || E'\nFAIL 2'; exception when others then o := o || E'\nok 2 ' || sqlerrm; end;
  execute 'reset role'; perform set_config('request.jwt.claims', json_build_object('sub', uf, 'role', 'authenticated', 'aal', 'aal1')::text, true); execute 'set local role authenticated';
  o := o || case when not can_read_award_letters() then E'\nok' else E'\nFAIL' end || ' 3 finance without the authenticator step can''t';
  execute 'reset role'; perform set_config('request.jwt.claims', json_build_object('sub', uf, 'role', 'authenticated', 'aal', 'aal2')::text, true); execute 'set local role authenticated';
  o := o || case when can_read_award_letters() then E'\nok' else E'\nFAIL' end || ' 4 finance can';

  -- fill in an award: only what's sent changes, and the money is worked out again
  r := save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', aw, 'seen', '{"award_amount":5000,"out_of_hours_rate":null}'::jsonb,
    'fields', '{"award_amount":"6000","out_of_hours_rate":"72.00","hours_allowed":"10","hours_allowed_period":"week","atw_adviser_email":"PAT@Example.com"}'::jsonb));
  select * into f from funding_accounts where id = aw;
  o := o || case when f.award_amount = 6000 and f.amount_remaining = 5000 and f.out_of_hours_rate = 72 and f.hourly_rate = 52 and f.hours_allowed_period = 'week' and f.atw_adviser_email = 'pat@example.com' and f.manager_name = 'Mo' then E'\nok' else E'\nFAIL' end || ' 5 updated ' || r::text;
  select * into h from settings_history where key = 'award_letter:AL-1' order by id desc limit 1;
  o := o || case when h.changed_by = fin and (h.old_value->>'award_amount')::numeric = 5000 and (h.new_value->>'award_amount')::numeric = 6000 and not h.new_value ? 'hourly_rate' then E'\nok' else E'\nFAIL' end || ' 6 history ' || coalesce(h.new_value::text, 'none');
  begin perform save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', aw, 'seen', '{"award_amount":5000}'::jsonb, 'fields', '{"award_amount":"7000"}'::jsonb)); o := o || E'\nFAIL 7 stale'; exception when others then o := o || E'\nok 7 ' || sqlerrm; end;
  begin perform save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', aw, 'fields', '{"opening_used":"0"}'::jsonb)); o := o || E'\nFAIL 8'; exception when others then o := o || E'\nok 8 ' || sqlerrm; end;
  begin perform save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', aw, 'fields', '{"hourly_rate":"6000"}'::jsonb)); o := o || E'\nFAIL 9'; exception when others then o := o || E'\nok 9 ' || sqlerrm; end;
  begin perform save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', aw, 'fields', '{"end_date":"2020-01-01"}'::jsonb)); o := o || E'\nFAIL 10'; exception when others then o := o || E'\nok 10 ' || sqlerrm; end;
  r := save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', aw, 'fields', '{"out_of_hours_rate":""}'::jsonb));
  select * into f from funding_accounts where id = aw; o := o || case when f.out_of_hours_rate is null then E'\nok' else E'\nFAIL' end || ' 11 a box can be cleared';

  -- a renewal: its own award, full amount, manager carried over, the old one untouched
  r := save_award_letter(jsonb_build_object('mode', 'new', 'funding_id', aw, 'fields', jsonb_build_object('atw_reference', 'AL-REF', 'start_date', current_date + 21, 'end_date', current_date + 385, 'award_amount', '8000', 'hourly_rate', '60')));
  nw := (r->>'id')::uuid; select * into f from funding_accounts where id = nw;
  o := o || case when nw <> aw and f.amount_remaining = 8000 and f.status = 'active' and f.manager_email = 'mo@example.com' and f.holder_id = alex and f.hours_allowed is null and f.opening_used = 0 then E'\nok' else E'\nFAIL' end || ' 12 renewal ' || r::text;
  select * into f from funding_accounts where id = aw; o := o || case when f.award_amount = 6000 and f.amount_remaining = 5000 and f.end_date = current_date + 20 then E'\nok' else E'\nFAIL' end || ' 13 old award unchanged';
  begin perform save_award_letter(jsonb_build_object('mode', 'new', 'funding_id', aw, 'fields', jsonb_build_object('start_date', current_date + 21, 'end_date', current_date + 385, 'award_amount', '8000'))); o := o || E'\nFAIL 14 twice'; exception when others then o := o || E'\nok 14 ' || sqlerrm; end;
  begin perform save_award_letter(jsonb_build_object('mode', 'new', 'funding_id', aw, 'fields', '{"award_amount":"1"}'::jsonb)); o := o || E'\nFAIL 15'; exception when others then o := o || E'\nok 15 ' || sqlerrm; end;

  -- a sign-up waiting for its letter
  r := save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', pend, 'fields', '{"hourly_rate":"60"}'::jsonb));
  o := o || case when r->>'status' = 'pending' then E'\nok' else E'\nFAIL' end || ' 16 still waiting without dates and money';
  r := save_award_letter(jsonb_build_object('mode', 'update', 'funding_id', pend, 'fields', jsonb_build_object('start_date', current_date - 1, 'end_date', current_date + 300, 'award_amount', '3000')));
  o := o || case when r->>'status' = 'active' and (r->>'remaining')::numeric = 3000 then E'\nok' else E'\nFAIL' end || ' 17 goes live ' || r::text;
  r := save_award_letter(jsonb_build_object('mode', 'new', 'holder_id', alex, 'fields', jsonb_build_object('start_date', current_date - 2, 'end_date', current_date + 200, 'award_amount', '900')));
  select * into f from funding_accounts where id = (r->>'id')::uuid; o := o || case when f.holder_name like 'Alex%' and f.amount_remaining = 900 then E'\nok' else E'\nFAIL' end || ' 18 first award for a client: ' || coalesce(f.holder_name, 'no name');
  execute 'reset role';
  o := o || case when not has_function_privilege('anon', 'public.save_award_letter(jsonb)', 'execute') and not has_function_privilege('anon', 'public.can_read_award_letters()', 'execute') then E'\nok' else E'\nFAIL' end || ' 19 not open to the public';
  raise exception 'RESULTS%', o;
end $$;
