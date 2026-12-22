-- Invoices typed by hand, and changes to a draft invoice's lines (Finance dashboard, 22 Dec 2026).
-- The ledger stays the truth: every hand-made line, and every change to a session's line, is an adjustment entry whose
-- reference starts with HAND-, so revenue and what's left on an award always match the invoice. Session charges are never edited.
-- Only draft invoices can be changed. A sent one is locked: void it and make it again, or use an adjustment.

alter table public.invoices
  add column if not exists hand_made boolean not null default false,  -- started from "New invoice", not from sessions
  add column if not exists notes text,                                -- extra wording shown at the bottom of the invoice
  add column if not exists edited_at timestamptz,
  add column if not exists edited_by uuid references public.people(id) on delete set null,
  add column if not exists crm_stale boolean not null default false;  -- the CRM draft doesn't have the latest changes yet

create table if not exists public.invoice_edits (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  at timestamptz not null default now(),
  by_id uuid references public.people(id) on delete set null,
  by_name text,
  reason text,
  warnings jsonb not null default '[]',  -- what the person was warned about and saved anyway
  before jsonb,                          -- null when the invoice was created
  after jsonb not null
);
create index if not exists invoice_edits_invoice on public.invoice_edits (invoice_id, at desc);
alter table public.invoice_edits enable row level security;
revoke all on public.invoice_edits from anon, authenticated;
grant select on public.invoice_edits to authenticated;
drop policy if exists invoice_edits_fin on public.invoice_edits;
create policy invoice_edits_fin on public.invoice_edits for select to authenticated using ((select private.is_finance()));

-- Who a hand-made invoice goes to: an organisation, a funding account (Access to Work award or contract) or a private client.
-- Same keys as private.payer_for, so hand-made and automatic invoices for one payer sit together.
create or replace function private.hand_payer(p_kind text, p_id uuid) returns jsonb
language plpgsql stable security definer set search_path to 'public' as $$
declare o organisations; per people; p jsonb;
begin
  if p_kind = 'org' then
    select * into o from organisations where id = p_id;
    if o.id is null then raise exception 'Choose who the invoice is for'; end if;
    select * into per from people where organisation_id = o.id order by org_admin desc, created_at limit 1;
    return jsonb_build_object('kind', 'organisation', 'key', 'org:' || o.id, 'name', o.name, 'organisation_id', o.id,
      'person_id', per.id, 'email', coalesce(o.invoice_email, per.email), 'po', o.default_po);
  elsif p_kind = 'fund' then
    if not exists (select 1 from funding_accounts where id = p_id) then raise exception 'Choose who the invoice is for'; end if;
    p := private.payer_for(null, p_id);
    if p->>'kind' = 'prepaid' then raise exception 'That account is prepaid, so it isn''t invoiced'; end if;
    return p;
  elsif p_kind = 'person' then
    select * into per from people where id = p_id;
    if per.id is null then raise exception 'Choose who the invoice is for'; end if;
    return jsonb_build_object('kind', 'client', 'key', 'person:' || per.id, 'person_id', per.id, 'email', per.email,
      'name', coalesce(nullif(trim(coalesce(per.first_name, '') || ' ' || coalesce(per.last_name, '')), ''), 'Client'));
  end if;
  raise exception 'Choose who the invoice is for';
end $$;

-- One session's line, laid out like private.create_invoices_core and private.rebuild_invoice_lines do it. Keep the three in step.
create or replace function private.session_line(p_ledger uuid) returns jsonb
language sql stable security definer set search_path to 'public' as $$
  select jsonb_build_object('ledger_id', l.id, 'date', l.entry_date, 'reference', l.booking_reference,
    'service', b.service, 'start_time', b.start_time, 'minutes', l.minutes, 'deaf_person', coalesce(b.deaf_person_name, b.client_name),
    'amount', case when l.direction = 'credit' then -l.amount else l.amount end, 'description', l.description, 'adjustment', l.entry_type = 'adjustment',
    'support_type', b.support_type,
    'worker', coalesce(nullif(trim(coalesce(w.first_name, '') || ' ' || coalesce(w.last_name, '')), ''), nullif(trim(b.interpreter_name), '')),
    'ts_start', coalesce(t.start_time, case when t.id is null then b.start_time end),
    'ts_end', coalesce(t.end_time, case when t.id is null and b.start_time ~ '^\d{1,2}:\d{2}$' and b.duration_minutes > 0
                                        then to_char(b.start_time::time + make_interval(mins => b.duration_minutes), 'HH24:MI') end),
    'quote', private.quote_charge_side(t.id),
    'late_cancel', l.reference ~ '-LC')
  from ledger_entries l left join bookings b on b.id = l.booking_id
  left join lateral (select t.* from timesheets t where t.booking_id = l.booking_id and t.status = 'approved' and l.reference ~ '-C\d+$'
                     order by t.submitted_at nulls last, t.id offset (substring(l.reference from '-C(\d+)$')::int - 1) limit 1) t on true
  left join people w on w.id = coalesce(t.interpreter_id, b.interpreter_id)
  where l.id = p_ledger $$;

-- Could a line typed for one of these dates be charging for something already in the system? One message per find.
create or replace function private.hand_line_clashes(p_inv uuid, p_payer jsonb, p_dates date[]) returns jsonb
language sql stable security definer set search_path to 'public' as $$
  with bk as (
    select b.id, b.reference, b.start_date, b.status, l.id as led, l.invoice_id, i.invoice_number
    from bookings b
    left join lateral (select x.id, x.invoice_id from ledger_entries x where x.booking_id = b.id and x.entry_type = 'charge' and x.status <> 'void'
                       order by (x.invoice_id is not distinct from p_inv) desc limit 1) l on true
    left join invoices i on i.id = l.invoice_id
    where b.start_date = any(p_dates)
      and (b.status <> 'cancelled' or l.id is not null)
      and (l.invoice_id is null or l.invoice_id is distinct from p_inv)
      and case p_payer->>'kind'
        when 'organisation' then b.organisation_id = (p_payer->>'organisation_id')::uuid
          or b.funding_id in (select f.id from funding_accounts f where f.organisation_id = (p_payer->>'organisation_id')::uuid)
        when 'client' then coalesce(b.client_id, b.booker_id) = (p_payer->>'person_id')::uuid and b.organisation_id is null
        else b.funding_id = (p_payer->>'funding_id')::uuid
          or (b.funding_id is null and b.client_id = (p_payer->>'person_id')::uuid) end
  ), m as (
    select start_date as d, 'Session ' || reference || ' on ' || to_char(start_date, 'FMDD Mon') ||
      case when invoice_id is not null then ' is already on ' || coalesce('invoice ' || invoice_number, 'another draft invoice')
           when led is not null then ' is waiting in Ready to invoice. Add it from there instead of typing it'
           else ' is booked, so it will be invoiced by itself once its timesheet is approved' end || '.' as t
    from bk
    union
    select (e->>'date')::date, coalesce('Invoice ' || i.invoice_number, 'Another draft invoice') || ' already has a line typed by hand for ' ||
      coalesce(i.payer_name, 'this payer') || ' on ' || to_char((e->>'date')::date, 'FMDD Mon') || '.'
    from invoices i, jsonb_array_elements(i.lines) e
    where i.payer_key = p_payer->>'key' and i.status <> 'void' and i.id is distinct from p_inv
      and e->>'ledger_id' is null and e->>'date' ~ '^\d{4}-\d{2}-\d{2}$' and (e->>'date')::date = any(p_dates))
  select coalesce(jsonb_agg(t order by d, t), '[]') from m $$;

-- Create a draft invoice, or change one. Returns {id} when saved, or {warnings: [...]} when there is something to check first;
-- send confirm: true to save it anyway.
--   p: { id?, payer_type?, payer_id?, email, po, notes, issue_date, due_date, reason, seen, confirm, lines: [...] }
--   line, a session as it stands:  { ledger_id }
--   line, a session changed here:  { ledger_id, edited: true, text, qty, price, unit }
--   line, typed by hand:           { date?, text, qty, price, unit }          unit: 'hours' or 'each'
create or replace function public.save_invoice(p jsonb) returns jsonb
language plpgsql security definer set search_path to 'public' as $$
declare
  i invoices; me people; cfg jsonb; payer jsonb; is_new boolean := nullif(p->>'id', '') is null; inv uuid; before jsonb;
  ln jsonb; old jsonb; out_lines jsonb := '[]'; n int := 0; l ledger_entries; amt numeric; qty numeric; price numeric; txt text; un text; d date; mins int; was numeric;
  keep uuid[] := '{}'; dropped uuid[]; want jsonb := '[]'; w record; h record; warns jsonb := '[]'; new_dates date[] := '{}'; had_dates date[] := '{}';
  sub numeric := 0; vr numeric; d0 date; d1 date; issue date; due date; mail text; why text := nullif(trim(p->>'reason'), ''); touched boolean := false; k text;
  f funding_accounts; base numeric; ooh numeric; pr jsonb; stamp text := to_char(clock_timestamp(), 'YYMMDDHH24MISSMS');
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  me := private.me();
  select value into cfg from app_settings where key = 'finance';
  vr := coalesce((cfg->>'vat_rate')::numeric, 0);

  if is_new then
    payer := private.hand_payer(p->>'payer_type', nullif(p->>'payer_id', '')::uuid);
    inv := gen_random_uuid();
  else
    select * into i from invoices where id = (p->>'id')::uuid for update;
    if i.id is null then raise exception 'Invoice not found'; end if;
    if i.status <> 'draft' then raise exception 'Only a draft can be changed. This one is %: void it and make it again, or add an adjustment', replace(i.status, '_', ' '); end if;
    if i.edited_at is distinct from nullif(p->>'seen', '')::timestamptz then raise exception 'Someone else has changed this invoice since you opened it. Close it and open it again'; end if;
    if exists (select 1 from jsonb_array_elements(i.lines) e where e->>'ledger_id' is null and not coalesce((e->>'hand')::boolean, false)) then
      raise exception 'This invoice was built by hand in the CRM, so change it there'; end if;
    inv := i.id;
    payer := jsonb_build_object('kind', i.payer_kind, 'key', i.payer_key, 'name', i.payer_name, 'person_id', i.person_id, 'organisation_id', i.organisation_id, 'funding_id', i.funding_id, 'ref', i.atw_reference);
    before := jsonb_build_object('lines', i.lines, 'total', i.total, 'email', i.payer_email, 'po', i.po_number, 'notes', i.notes, 'issue_date', i.issue_date, 'due_date', i.due_date);
    select coalesce(array_agg(distinct (e->>'date')::date), '{}') into had_dates from jsonb_array_elements(i.lines) e where (e->>'hand')::boolean and e->>'date' is not null;
  end if;

  mail := lower(nullif(trim(p->>'email'), ''));
  if mail is null then raise exception 'Add the email the invoice goes to'; end if;
  if mail !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'That email doesn''t look right'; end if;
  issue := coalesce(nullif(p->>'issue_date', '')::date, current_date);
  due := coalesce(nullif(p->>'due_date', '')::date, issue + coalesce((cfg->>'payment_terms_days')::int, 30));
  if due < issue then raise exception 'The due date is before the invoice date'; end if;
  if jsonb_typeof(p->'lines') is distinct from 'array' or jsonb_array_length(p->'lines') = 0 then raise exception 'Add at least one line'; end if;
  if jsonb_array_length(p->'lines') > 300 then raise exception 'That''s more than 300 lines. Split it into two invoices'; end if;

  if payer->>'kind' = 'atw' then
    select * into f from funding_accounts where id = (payer->>'funding_id')::uuid;
    select v.prices into pr from rate_card_versions v where v.card_id = coalesce(f.rate_card_id,
      (select c.id from rate_cards c where c.kind = 'customer' and c.status = 'active' and 'atw' = any(c.default_for) order by c.created_at limit 1)) order by v.effective_from desc limit 1;
    base := coalesce(f.hourly_rate, (pr->'lines'->'interpreter.onsite'->>'hourly')::numeric);
    ooh := coalesce(f.out_of_hours_rate, round(base * (1 + coalesce((pr->>'out_of_hours_pct')::numeric, 0) / 100), 2));
  end if;

  for ln in select value from jsonb_array_elements(p->'lines') loop
    n := n + 1; l := null; old := null;
    if nullif(ln->>'ledger_id', '') is not null then
      select * into l from ledger_entries where id = (ln->>'ledger_id')::uuid for update;
      if l.id is null or l.entry_type not in ('charge', 'adjustment') or l.reference like 'HAND-%' then raise exception 'Line %: session not found', n; end if;
      if l.id = any(keep) then raise exception 'Line %: that session is on the invoice twice', n; end if;
      if l.invoice_id is distinct from inv or l.invoice_id is null then
        if l.invoice_id is not null or l.status <> 'posted' then raise exception 'Line %: session % is already on another invoice', n, coalesce(l.booking_reference, l.reference); end if;
        if private.payer_for(l.booking_id, l.funding_id)->>'key' is distinct from payer->>'key' then raise exception 'Line %: session % is billed to someone else', n, coalesce(l.booking_reference, l.reference); end if;
        touched := true;
      end if;
      keep := keep || l.id;
      if not is_new then select e into old from jsonb_array_elements(i.lines) e where e->>'ledger_id' = l.id::text limit 1; end if;
      -- a session with no change keeps the wording and layout it had
      if not coalesce((ln->>'edited')::boolean, false) then
        if old is null or (old->>'edited')::boolean then old := private.session_line(l.id); touched := true; end if;
        out_lines := out_lines || jsonb_build_array(old);
        sub := sub + (old->>'amount')::numeric;
        d0 := least(d0, l.entry_date); d1 := greatest(d1, l.entry_date);
        continue;
      end if;
    end if;

    txt := nullif(trim(regexp_replace(coalesce(ln->>'text', ''), '\s+', ' ', 'g')), '');
    if txt is null then raise exception 'Line %: say what it''s for', n; end if;
    if length(txt) > 200 then raise exception 'Line %: keep the description under 200 characters', n; end if;
    begin qty := round((ln->>'qty')::numeric, 2); price := round((ln->>'price')::numeric, 2);
    exception when others then raise exception 'Line %: check the quantity and price', n; end;
    if coalesce(qty, 0) <= 0 or qty > 10000 or price is null or abs(price) > 100000 then raise exception 'Line %: check the quantity and price', n; end if;
    un := case when ln->>'unit' = 'hours' then 'hours' else 'each' end;
    amt := round(qty * price, 2);

    if l.id is not null then
      was := case when l.direction = 'credit' then -l.amount else l.amount end; d := l.entry_date;
      mins := case when un = 'hours' then round(qty * 60)::int else l.minutes end;
      old := private.session_line(l.id) || jsonb_build_object('edited', true, 'text', txt, 'qty', qty, 'price', price, 'unit', un, 'amount', amt, 'minutes', mins, 'was', was);
      if amt <> was or mins <> l.minutes then
        want := want || jsonb_build_object('k', left(l.id::text, 8), 'date', d, 'amount', amt - was, 'minutes', mins - l.minutes, 'booking_id', l.booking_id, 'ref', l.booking_reference, 'fund', l.funding_id,
          'desc', 'Invoice line changed: ' || txt);
      end if;
    else
      d := nullif(ln->>'date', '')::date;
      if d is not null and (d < current_date - 1100 or d > current_date + 400) then raise exception 'Line %: check the date', n; end if;
      if d is null and payer->>'kind' = 'atw' then raise exception 'Line %: Access to Work needs a date on every line', n; end if;
      mins := case when un = 'hours' then round(qty * 60)::int else 0 end;
      old := jsonb_build_object('hand', true, 'date', d, 'text', txt, 'qty', qty, 'price', price, 'unit', un, 'amount', amt, 'minutes', mins);
      if d is not null and not d = any(had_dates) then new_dates := new_dates || d; end if;
      -- one ledger entry a day keeps the CRM's ledger records readable on long invoices
      want := want || jsonb_build_object('k', to_char(coalesce(d, issue), 'YYMMDD'), 'date', coalesce(d, issue), 'amount', amt, 'minutes', mins, 'fund', payer->>'funding_id', 'desc', txt);
    end if;
    if base is not null and un = 'hours' and price not in (base, ooh) then
      warns := warns || to_jsonb(format('%s: £%s an hour isn''t the award''s rate (£%s, or £%s out of hours).', txt || coalesce(' on ' || to_char(d, 'FMDD Mon'), ''), to_char(price, 'FM999990.00'), to_char(base, 'FM999990.00'), to_char(ooh, 'FM999990.00')));
    end if;
    out_lines := out_lines || jsonb_build_array(old);
    sub := sub + amt;
    d0 := least(d0, coalesce(d, issue)); d1 := greatest(d1, coalesce(d, issue));
  end loop;
  if sub <= 0 then raise exception 'The invoice has to come to more than £0'; end if;

  if not is_new then
    -- sessions taken off go back to Ready to invoice
    select coalesce(array_agg(x.id), '{}') into dropped from ledger_entries x where x.invoice_id = inv and x.reference not like 'HAND-%' and x.id <> all(keep);
    touched := touched or out_lines is distinct from i.lines;
    if touched and not i.hand_made and length(coalesce(why, '')) < 5 then raise exception 'Say why you''re changing the lines (a few words)'; end if;
  end if;
  if new_dates <> '{}' then warns := private.hand_line_clashes(inv, payer, new_dates) || warns; end if;
  if jsonb_array_length(warns) > 0 and not coalesce((p->>'confirm')::boolean, false) then return jsonb_build_object('warnings', warns); end if;

  if is_new then
    insert into invoices (id, payer_key, payer_kind, payer_name, payer_email, person_id, organisation_id, funding_id, po_number, atw_reference, period_start, period_end, status, issue_date, due_date, created_by, hand_made, edited_at, edited_by)
    values (inv, payer->>'key', payer->>'kind', payer->>'name', mail, nullif(payer->>'person_id', '')::uuid, nullif(payer->>'organisation_id', '')::uuid, nullif(payer->>'funding_id', '')::uuid,
      nullif(trim(p->>'po'), ''), payer->>'ref', d0, d1, 'draft', issue, due, me.id, true, clock_timestamp(), me.id);
  else
    update bookings b set status = 'completed' where b.status = 'invoiced' and b.id in (select x.booking_id from ledger_entries x where x.id = any(dropped))
      and not exists (select 1 from ledger_entries y where y.booking_id = b.id and y.entry_type = 'charge' and y.status <> 'void' and y.invoice_id is not null and y.id <> all(dropped));
    update ledger_entries set invoice_id = null, status = 'posted' where id = any(dropped);
  end if;
  update ledger_entries set invoice_id = inv, status = 'invoiced' where id = any(keep) and invoice_id is null;
  update bookings set status = 'invoiced' where status = 'completed' and id in (select booking_id from ledger_entries where id = any(keep) and entry_type = 'charge');

  -- ledger entries for the hand-made part: keep the ones that still match, cancel the rest, add what's missing
  for h in select x.* from ledger_entries x where x.invoice_id = inv and x.reference like 'HAND-%' loop
    if not exists (select 1 from (select q->>'k' as wk, sum((q->>'amount')::numeric) a, sum((q->>'minutes')::int) m from jsonb_array_elements(want) q group by 1) s
                   where s.wk = split_part(h.reference, '-', 3) and s.a = case when h.direction = 'credit' then -h.amount else h.amount end
                     and s.m = case when h.direction = 'credit' then -h.minutes else h.minutes end) then
      update ledger_entries set status = 'void', invoice_id = null where id = h.id;
    end if;
  end loop;
  for w in select q->>'k' as wk, min(q->>'date')::date as dt, sum((q->>'amount')::numeric) as a, sum((q->>'minutes')::int) as m, count(*) as c, min(q->>'desc') as descr,
             min(q->>'booking_id')::uuid as bid, min(q->>'ref') as bref, min(q->>'fund')::uuid as fund
           from jsonb_array_elements(want) q group by 1 loop
    if exists (select 1 from ledger_entries x where x.invoice_id = inv and x.reference like 'HAND-%' and split_part(x.reference, '-', 3) = w.wk) or (w.a = 0 and w.m = 0) then continue; end if;
    insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description, invoice_id, created_by)
    values ('HAND-' || left(inv::text, 8) || '-' || w.wk || '-' || stamp, 'adjustment', (case when w.a < 0 then 'credit' else 'debit' end)::ledger_direction, abs(w.a), case when w.a < 0 then -w.m else w.m end,
      w.dt, 'invoiced', w.bid, w.fund, w.bref, (select fa.reference from funding_accounts fa where fa.id = w.fund),
      left(case when w.c > 1 then w.c || ' invoice lines added by hand' when w.bid is null then 'Invoice line added by hand: ' || w.descr else w.descr end || coalesce(' (' || why || ')', ''), 300), inv, me.id);
  end loop;

  update invoices set lines = out_lines, subtotal = sub, vat = round(sub * vr / 100, 2), total = sub + round(sub * vr / 100, 2), period_start = d0, period_end = d1,
    payer_email = mail, po_number = nullif(trim(p->>'po'), ''), notes = nullif(trim(p->>'notes'), ''), issue_date = issue, due_date = due,
    edited_at = clock_timestamp(), edited_by = me.id, crm_stale = crm_invoice_id is not null, check_override = case when touched then null else check_override end
  where id = inv returning * into i;
  if i.payer_kind = 'atw' then update invoices set check_issues = private.atw_invoice_issues(inv), checked_at = now() where id = inv; end if;
  insert into invoice_edits (invoice_id, by_id, by_name, reason, warnings, before, after)
  values (inv, me.id, trim(coalesce(me.first_name, '') || ' ' || coalesce(me.last_name, '')), why, warns, before,
    jsonb_build_object('lines', i.lines, 'total', i.total, 'email', i.payer_email, 'po', i.po_number, 'notes', i.notes, 'issue_date', i.issue_date, 'due_date', i.due_date));
  return jsonb_build_object('id', inv, 'total', i.total);
end $$;

revoke all on function private.hand_payer(text, uuid), private.session_line(uuid), private.hand_line_clashes(uuid, jsonb, date[]) from public, anon, authenticated;
revoke all on function public.save_invoice(jsonb) from public, anon;
grant execute on function public.save_invoice(jsonb) to authenticated;

-- Existing functions, edited in place. This stops if one isn't as expected, and does nothing if it's already done.
create or replace function pg_temp.patch(fn regprocedure, was text, now_ text, done text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(fn);
begin
  if position(done in d) > 0 then return; end if;
  if length(d) - length(replace(d, was, '')) <> length(was) then raise exception '% has changed: expected "%" once', fn, was; end if;
  execute replace(d, was, now_);
end $$;
do $do$ begin
  -- voiding: sessions go back to Ready to invoice at their own price; lines typed by hand are cancelled, not billed again
  perform pg_temp.patch('public.void_invoice(uuid)', $a$  update ledger_entries set invoice_id = null, status = 'posted' where invoice_id = p_id;$a$,
    $b$  update ledger_entries set invoice_id = null, status = 'void' where invoice_id = p_id and reference like 'HAND-%';
  update ledger_entries set invoice_id = null, status = 'posted' where invoice_id = p_id;$b$, 'HAND-');
  perform pg_temp.patch('private.atw_invoice_issues(uuid)', $a$string_agg(distinct coalesce(l.booking_reference, l.reference) || ' ('$a$,
    $b$string_agg(distinct coalesce(l.booking_reference, case when l.reference like 'HAND-%' then 'a line added by hand' else l.reference end) || ' ('$b$, 'a line added by hand');
  -- the check before an Access to Work invoice goes: was this session already billed on a line typed by hand?
  perform pg_temp.patch('private.atw_invoice_issues(uuid)', $a$  if coalesce(trim(i.payer_email), '') = '' then$a$,
    $b$  select count(*), string_agg(distinct l.booking_reference || ' (' || to_char(l.entry_date, 'DD Mon') || ', invoice ' || coalesce(o.invoice_number, 'draft') || ')', ', ') into n, d
  from ledger_entries l join invoices o on o.payer_key = i.payer_key and o.id <> i.id and o.status <> 'void' and o.lines @> jsonb_build_array(jsonb_build_object('hand', true, 'date', l.entry_date))
  where l.invoice_id = i.id and l.entry_type = 'charge';
  if n > 0 then iss := iss || to_jsonb('May already be billed on a line typed by hand: ' || d); end if;
  if coalesce(trim(i.payer_email), '') = '' then$b$, 'typed by hand');
end $do$;
