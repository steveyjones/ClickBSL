-- VRS: an on-demand "Call" can ring an ordinary phone (Steve, 21 Dec 2026).
-- 1. The Deaf client taps Call and types the number (e.g. their GP).
-- 2. An interpreter takes it like any Connect now call.
-- 3. The interpreter taps Dial: edge function vrs-dial asks Twilio to ring the number from
--    ClickBSL's UK number; when it's answered, Twilio joins the phone into the Daily video room.
-- 4. end_call logs the minutes against the call's funding (AtW or subscription), as today,
--    and hangs up the phone if it's still connected.
-- Settings: app_settings.vrs. mode 'test' places no real phone calls.

alter table public.calls
  add column if not exists dial_number text,          -- E.164, e.g. +442071234567
  add column if not exists dial_label text,           -- who they're ringing, e.g. "My GP"
  add column if not exists dial_status text,          -- null | dialing | ringing | answered | ended | failed
  add column if not exists dial_ref text,             -- Twilio Call SID (or 'test-…')
  add column if not exists dial_error text,
  add column if not exists dial_test boolean not null default false,
  add column if not exists dial_started_at timestamptz,
  add column if not exists dial_answered_at timestamptz,
  add column if not exists dial_ended_at timestamptz,
  add column if not exists phone_minutes int;

do $$ begin
  alter table public.calls add constraint calls_dial_status_chk
    check (dial_status is null or dial_status in ('dialing','ringing','answered','ended','failed'));
exception when duplicate_object then null; end $$;

insert into public.app_settings (key, value) values ('vrs', jsonb_build_object(
  'mode', 'test',               -- test | live
  'caller_id', null,            -- ClickBSL's UK Twilio number, E.164 (+44…)
  'ring_seconds', 45,           -- how long to ring before giving up
  'uk_only', true
)) on conflict (key) do nothing;

-- Tidy a typed number into E.164 and refuse numbers ClickBSL must not ring.
-- Emergency numbers are refused with a pointer to 999 BSL (Ofcom's approved emergency relay).
create or replace function public.vrs_normalise_number(p_number text)
returns text language plpgsql stable security definer set search_path to 'public' as $$
declare n text; uk_only boolean;
begin
  n := regexp_replace(coalesce(p_number, ''), '[\s\-\.\(\)]', '', 'g');
  if n = '' then return null; end if;
  if n in ('999', '112', '911') or n ~ '^(\+44|0044|0)?(999|112)$' then
    raise exception 'For an emergency, use 999 BSL (999bsl.co.uk). ClickBSL is not an emergency service.';
  end if;
  if n ~ '^00' then n := '+' || substr(n, 3);
  elsif n ~ '^0' then n := '+44' || substr(n, 2);
  elsif n ~ '^44' then n := '+' || n;
  end if;
  if n !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'That doesn''t look like a phone number. Check it and try again.'; end if;
  if n ~ '^\+44(999|112)' then raise exception 'For an emergency, use 999 BSL (999bsl.co.uk). ClickBSL is not an emergency service.'; end if;
  select coalesce((value->>'uk_only')::boolean, true) into uk_only from app_settings where key = 'vrs';
  if coalesce(uk_only, true) and n !~ '^\+44' then raise exception 'ClickBSL can only ring UK numbers at the moment.'; end if;
  -- Premium rate (09), directory enquiries (118), personal numbering (070): costly or used for fraud.
  if n ~ '^\+44(9|118|70)' then raise exception 'ClickBSL can''t ring premium rate, 118 or 070 numbers.'; end if;
  return n;
end $$;
revoke all on function public.vrs_normalise_number(text) from public, anon;
grant execute on function public.vrs_normalise_number(text) to authenticated, service_role;

-- request_call gains the number to ring (only for mode 'call').
drop function if exists public.request_call(text, text, public.support_type);
create or replace function public.request_call(p_mode text default 'call', p_note text default null,
  p_support public.support_type default 'interpreter', p_dial_number text default null, p_dial_label text default null)
 returns uuid language plpgsql security definer set search_path to 'public' as $function$
declare me people; fid uuid; cid uuid; num text;
begin
  select * into me from people where auth_user_id = auth.uid();
  if me.id is null then raise exception 'not signed in'; end if;
  if nullif(trim(p_dial_number), '') is not null then
    if coalesce(p_mode, 'call') <> 'call' then raise exception 'Only a Call can ring a phone number'; end if;
    num := vrs_normalise_number(p_dial_number);
  end if;
  select id into fid from funding_accounts
    where holder_id = me.id and status in ('active','low')
      and ('on_demand' = any(services_allowed))
      and (minutes_remaining is null or minutes_remaining > 0)
      and (end_date is null or end_date >= current_date)
    order by end_date desc nulls last limit 1;
  if fid is null and not private.is_staff() then
    raise exception 'You have no on-demand minutes left. Please top up or contact ClickBSL.';
  end if;
  update calls set status = 'cancelled', ended_at = now() where client_id = me.id and status = 'waiting';
  insert into calls (client_id, client_name, funding_id, mode, note, status, queued_at, support_type, dial_number, dial_label)
  values (me.id, trim(coalesce(me.first_name,'') || ' ' || coalesce(me.last_name,'')), fid, coalesce(p_mode,'call'), p_note, 'waiting', now(),
          coalesce(p_support, 'interpreter'), num, nullif(left(trim(p_dial_label), 60), ''))
  returning id into cid;
  return cid;
end $function$;
revoke all on function public.request_call(text, text, public.support_type, text, text) from public, anon;
grant execute on function public.request_call(text, text, public.support_type, text, text) to authenticated;

-- When a call finishes while the phone is still connected: close the phone leg,
-- work out the phone minutes, and ask vrs-dial to hang up at Twilio.
create or replace function private.calls_vrs_close() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  if new.status in ('ended', 'cancelled') and old.status not in ('ended', 'cancelled')
     and old.dial_status in ('dialing', 'ringing', 'answered') then
    new.dial_status := 'ended';
    new.dial_ended_at := now();
    if old.dial_answered_at is not null then
      new.phone_minutes := greatest(1, ceil(extract(epoch from (now() - old.dial_answered_at)) / 60.0)::int);
    end if;
    if not old.dial_test and old.dial_ref is not null then
      perform private.call_fn('vrs-dial', jsonb_build_object('action', 'hangup', 'call_id', old.id));
    end if;
  end if;
  return new;
end $$;
drop trigger if exists t_calls_vrs_close on public.calls;
create trigger t_calls_vrs_close before update of status on public.calls
  for each row execute function private.calls_vrs_close();

-- end_call: unchanged billing (the interpreter's whole session, at least 1 minute, against the
-- call's funding), but the ledger line says when it was a phone call and who was rung.
create or replace function public.end_call(p_call uuid)
 returns integer language plpgsql security definer set search_path to 'public' as $function$
declare me people; c calls; mins int; fref text;
begin
  select * into me from people where auth_user_id = auth.uid();
  select * into c from calls where id = p_call for update;
  if c.id is null then raise exception 'call not found'; end if;
  if not (c.client_id = me.id or c.interpreter_id = me.id or private.is_staff()) then raise exception 'not your call'; end if;
  if c.status = 'waiting' then
    update calls set status = 'cancelled', ended_at = now() where id = c.id; return 0;
  end if;
  if c.status <> 'active' then return coalesce(c.billed_minutes,0); end if;
  mins := greatest(1, ceil(extract(epoch from (now() - c.started_at)) / 60.0)::int);
  update calls set status = 'ended', ended_at = now(), billed_minutes = mins where id = c.id;
  if c.funding_id is not null then
    select reference into fref from funding_accounts where id = c.funding_id;
    insert into ledger_entries (reference, entry_type, direction, amount, minutes, entry_date, status, funding_id, funding_reference, description)
    values ('LE-CALL-' || left(c.id::text, 8), 'minutes_used', 'debit', 0, mins, current_date, 'posted', c.funding_id, fref,
            case when c.dial_started_at is not null
              then 'Video relay phone call' || coalesce(' to ' || c.dial_label, '') || ', ' || mins || ' min'
              else 'On-demand ' || c.mode || ' call, ' || mins || ' min' end);
  end if;
  return mins;
end $function$;
