-- Privacy gaps closed after the 22 Dec 2026 audit (Steve approved).
-- 1. Timesheet figures: the full quote (client charge AND interpreter pay) moves out of timesheets.quote, which clients and
--    interpreters can both read, into timesheet_quotes (staff only). Interpreters read their own pay from my_timesheet_pay.
--    Invoice lines carry only the charge side, pay statement lines only the pay side. Organisations no longer see
--    interpreter payouts in the ledger.
-- 2. Calls: the number to ring stays in private.call_numbers until an interpreter takes the call.
-- 3. Booking notes: "Imported from ... PS charged £..." is dropped for interpreters and co-workers. Staff and customers still see it.
-- The function changes patch the live definitions and stop if the expected text isn't there.

create or replace function pg_temp.patch(fn regprocedure, old text, new text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(fn);
begin
  if position(old in d) = 0 then raise exception 'patch: text not found in %: %', fn, old; end if;
  execute replace(d, old, new);
end $$;

-- ---------- 1. timesheet figures ----------
create table public.timesheet_quotes (
  timesheet_id uuid primary key references public.timesheets(id) on delete cascade,
  quote jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.timesheet_quotes enable row level security;
revoke all on public.timesheet_quotes from public, anon, authenticated;
grant select on public.timesheet_quotes to authenticated;
create policy tq_staff_read on public.timesheet_quotes for select to authenticated using ((select private.is_staff()));

insert into public.timesheet_quotes (timesheet_id, quote) select id, quote from public.timesheets where quote is not null;
update public.timesheets set quote = null where quote is not null;
-- Column kept (always empty) so app builds that still ask for it don't break.
alter table public.timesheets add constraint timesheets_quote_moved check (quote is null);
comment on column public.timesheets.quote is 'Always empty. Figures are in timesheet_quotes (staff) and my_timesheet_pay (own pay).';

create view public.my_timesheet_pay with (security_barrier = true) as
  select t.id as timesheet_id, (q.quote->>'payout')::numeric as payout
  from public.timesheets t join public.timesheet_quotes q on q.timesheet_id = t.id
  where t.interpreter_id = (select (private.me()).id) or (select private.is_staff());  -- staff: for View as
revoke all on public.my_timesheet_pay from public, anon, authenticated;
grant select on public.my_timesheet_pay to authenticated;

create function private.save_timesheet_quote(p_ts uuid, p_quote jsonb) returns void
language sql security definer set search_path to 'public' as $$
  insert into timesheet_quotes (timesheet_id, quote) values (p_ts, p_quote)
  on conflict (timesheet_id) do update set quote = excluded.quote, updated_at = now() $$;
create function private.quote_charge_side(p_ts uuid) returns jsonb
language sql stable security definer set search_path to 'public' as $$
  select jsonb_object_agg(e.key, e.value) from timesheet_quotes q, jsonb_each(q.quote) e
  where q.timesheet_id = p_ts and (e.key in ('worked', 'billable', 'charge') or e.key like 'client\_%') $$;
create function private.quote_pay_side(p_ts uuid) returns jsonb
language sql stable security definer set search_path to 'public' as $$
  select jsonb_object_agg(e.key, e.value) from timesheet_quotes q, jsonb_each(q.quote) e
  where q.timesheet_id = p_ts and e.key in ('worked', 'payout', 'pay_rate', 'pay_unit', 'pay_premium', 'pay_time', 'pay_mileage', 'pay_travel', 'pay_expenses') $$;
revoke all on function private.save_timesheet_quote(uuid, jsonb), private.quote_charge_side(uuid), private.quote_pay_side(uuid) from public, anon, authenticated;

select pg_temp.patch('public.submit_timesheet_v2(jsonb)', 'update timesheets set quote = private.quote_timesheet(tid) where id = tid;',
  'perform private.save_timesheet_quote(tid, private.quote_timesheet(tid));');
select pg_temp.patch('public.approve_timesheet(uuid, integer)', $q$update timesheets set status = 'approved', quote = qt,$q$,
  $q$perform private.save_timesheet_quote(t.id, qt);
    update timesheets set status = 'approved',$q$);
select pg_temp.patch('public.create_pay_run(date, date)', $q$'quote', t.quote$q$, $q$'quote', private.quote_pay_side(t.id)$q$);
select pg_temp.patch('private.create_invoices_core(date, text[], uuid)', $q$'quote', t.quote$q$, $q$'quote', private.quote_charge_side(t.id)$q$);
select pg_temp.patch('private.rebuild_invoice_lines(uuid)', $q$'quote', t.quote$q$, $q$'quote', private.quote_charge_side(t.id)$q$);

alter policy ledger_org_read on public.ledger_entries using (
  private.is_org_admin() and entry_type <> 'interpreter_payout'
  and (funding_id in (select f.id from public.funding_accounts f where f.organisation_id = private.my_org())
       or booking_id in (select b.id from public.my_bookings b where b.organisation_id = private.my_org())));

-- ---------- 2. number to ring ----------
create table private.call_numbers (
  call_id uuid primary key references public.calls(id) on delete cascade,
  dial_number text not null
);
alter table private.call_numbers enable row level security;
revoke all on private.call_numbers from public, anon, authenticated;

insert into private.call_numbers select id, dial_number from public.calls where status = 'waiting' and dial_number is not null;
update public.calls set dial_number = null where status = 'waiting' and dial_number is not null;
alter table public.calls add constraint calls_number_hidden_while_waiting check (status <> 'waiting' or dial_number is null);

select pg_temp.patch('public.request_call(text, text, support_type, text, text)', $q$'interpreter'), num, nullif($q$, $q$'interpreter'), null, nullif($q$);
select pg_temp.patch('public.request_call(text, text, support_type, text, text)', 'returning id into cid;',
  $q$returning id into cid;
  -- Kept off the call until an interpreter takes it (calls_reveal_number): every online interpreter can read the queue.
  if num is not null then insert into private.call_numbers (call_id, dial_number) values (cid, num); end if;$q$);

create function private.calls_reveal_number() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if old.status = 'waiting' and new.status <> 'waiting' then
    if new.status = 'active' and new.interpreter_id is not null then
      new.dial_number := coalesce(new.dial_number, (select n.dial_number from private.call_numbers n where n.call_id = new.id));
    end if;
    delete from private.call_numbers where call_id = new.id;
  end if;
  return new;
end $$;
revoke all on function private.calls_reveal_number() from public, anon, authenticated;
create trigger t_calls_reveal_number before update of status on public.calls
  for each row execute function private.calls_reveal_number();

-- ---------- 3. booking notes ----------
create function private.notes_for_worker(p_notes text) returns text
language sql immutable set search_path to '' as $$
  select case when s ~* 'PS charged' then null else nullif(btrim(s, E' \n\r\t'), '') end
  from (select regexp_replace(p_notes,
    '[^\n.]*INV-\d+(-[A-Z])?\. PS charged £[\d,]+(\.\d+)?\.?( [\d.]+ hr session billed as [\d.]+ hr \(PS [^)]*\)\.?)?', '', 'g') s) x $$;
revoke all on function private.notes_for_worker(text) from public, anon;
grant execute on function private.notes_for_worker(text) to authenticated;  -- used inside my_bookings

do $$
declare d text := pg_get_viewdef('public.my_bookings'::regclass);
begin
  if position('b.notes,' in d) = 0 then raise exception 'my_bookings: notes not found'; end if;
  execute 'create or replace view public.my_bookings with (security_barrier = true) as '
    || replace(d, 'b.notes,', 'case when v.customer then b.notes else private.notes_for_worker(b.notes) end as notes,');
end $$;
select pg_temp.patch('public.my_offers(uuid)', $q$'notes', b.notes$q$, $q$'notes', private.notes_for_worker(b.notes)$q$);
-- Booking changes can be read by the interpreter on the job too.
select pg_temp.patch('public.amend_booking(uuid, jsonb)', $q$'notes', b.notes$q$, $q$'notes', private.notes_for_worker(b.notes)$q$);
select pg_temp.patch('public.amend_booking(uuid, jsonb)', $q$'notes', nb.notes$q$, $q$'notes', private.notes_for_worker(nb.notes)$q$);
notify pgrst, 'reload schema';
