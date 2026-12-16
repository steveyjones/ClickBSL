-- Recurring booking series.
-- A booking that repeats (weekly, fortnightly or monthly) now creates real bookings for the repeat dates, linked by
-- bookings.series_id to a booking_series row. Each repeat is an ordinary booking (own CBSL reference, offers,
-- interpreter, timesheet, invoice line), so everything that works on one booking works on each session.
--
-- * Ends: on a date (repeat_until), after a number of sessions (repeat_count), or "until cancelled".
-- * Rolling: sessions are created up to app_settings.series.horizon_weeks ahead (default 12 weeks); a nightly job adds
--   the next ones until the series ends. So an open-ended series never fills the diary years ahead.
-- * Repeats are created as 'requested'. If the session before had an interpreter, they're written in as the
--   preferred interpreter so the matcher ranks them first; staff can then "Assign to the rest of the series".
-- * Messages: the client gets one "request received" (for the first session), and one confirmed / changed / cancelled
--   message when staff act on the whole series, not one per session. Interpreters still get one per session.
-- * If a repeat can't be created (for example, a client's funding has run out), the series stops there and
--   booking_series.stopped_reason says why. Staff see it on the booking.
--
-- Functions:
--   start_series(booking, repeats, until, count)  make an existing booking repeat (staff; or the client while it's still a request)
--   cancel_series(booking, reason)                 cancel this session and every later one (client, booker, org admin, staff)
--   staff_update_series(booking, changes)          change time, length, place, link or notes for this and later sessions
--   staff_assign_series(booking, person, note)     assign one interpreter / CSW to this and every later session that needs someone

create table if not exists public.booking_series (
  id uuid primary key default gen_random_uuid(),
  reference text not null unique,                 -- the first booking's reference; repeats are <reference>-2, -3 ...
  repeats repeats not null check (repeats <> 'once'),
  first_date date not null,
  start_time text,
  ends_on date,                                   -- no session after this date (null: until cancelled)
  max_sessions int check (max_sessions is null or max_sessions >= 1),
  generated int not null default 1,               -- sessions created so far, the first booking included
  status text not null default 'active' check (status in ('active', 'ended', 'cancelled')),
  stopped_reason text,
  client_id uuid references people(id) on delete set null,
  booker_id uuid references people(id) on delete set null,
  organisation_id uuid,
  cancelled_at timestamptz,
  cancellation_reason text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.bookings
  add column if not exists series_index int,       -- 1 = the first session of its series
  add column if not exists repeat_until date,      -- what the booker asked for when booking (read once, on insert)
  add column if not exists repeat_count int;

do $$ begin
  alter table public.bookings add constraint bookings_series_fk foreign key (series_id) references public.booking_series(id) on delete set null;
exception when duplicate_object then null; end $$;
create index if not exists bookings_series on public.bookings (series_id, series_index);

alter table public.booking_series enable row level security;
drop policy if exists series_read on public.booking_series;
create policy series_read on public.booking_series for select to authenticated using (
  private.is_staff() or client_id = (private.me()).id or booker_id = (private.me()).id
  or (organisation_id is not null and organisation_id = private.my_org() and private.is_org_admin())
  or exists (select 1 from bookings b where b.series_id = booking_series.id and (private.me()).id in (b.interpreter_id, b.coworker_id)));
grant select on public.booking_series to authenticated;

insert into app_settings (key, value) values ('series', '{"horizon_weeks": 12}') on conflict (key) do nothing;

-- date of session n (1 = first). Monthly keeps the same day of the month (31st becomes the month's last day).
create or replace function private.series_date(p_first date, p_repeats repeats, p_n int) returns date
language sql immutable set search_path to 'public' as $$
  select case p_repeats
    when 'weekly' then p_first + 7 * (p_n - 1)
    when 'fortnightly' then p_first + 14 * (p_n - 1)
    when 'monthly' then (p_first + make_interval(months => p_n - 1))::date
    else p_first end $$;

-- Keep only the first message of each kind per person across a series action; the client doesn't need twelve emails.
create or replace function private.series_quiet(p_ids uuid[], p_kind text, p_roles text[] default array['client', 'booker'])
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  update messages m set status = 'cancelled', error = 'Covered by the series message'
   where m.id in (
     select id from (
       select m2.id, row_number() over (partition by coalesce(m2.person_id::text, m2.to_email, m2.to_phone), m2.kind order by b.starts_at nulls last, m2.created_at) rn
         from messages m2 join bookings b on b.id = m2.booking_id
        where m2.booking_id = any(p_ids) and m2.kind = p_kind and m2.status = 'scheduled' and m2.role = any(p_roles)) x
     where rn > 1);
end $$;

-- Create the next sessions of a series, up to the horizon, its end date or its session count.
create or replace function private.series_extend(p_series uuid) returns int
language plpgsql security definer set search_path to 'public' as $$
declare s booking_series; src bookings; horizon date; n int; d date; made int := 0; stop_status text; stop_why text; prev_ack text;
begin
  select * into s from booking_series where id = p_series for update;
  if not found or s.status <> 'active' then return 0; end if;
  horizon := (now() at time zone 'Europe/London')::date + 7 * coalesce((select (value->>'horizon_weeks')::int from app_settings where key = 'series'), 12);
  -- the latest live session is the pattern, so a change made to "this and later sessions" carries on
  select * into src from bookings where series_id = s.id and status <> 'cancelled' order by series_index desc nulls last limit 1;
  if src.id is null then
    update booking_series set status = 'ended', stopped_reason = coalesce(stopped_reason, 'Every session was cancelled'), updated_at = now() where id = s.id;
    return 0;
  end if;
  prev_ack := coalesce(current_setting('clickbsl.skip_ack', true), '');
  perform set_config('clickbsl.skip_ack', 'on', true);
  n := s.generated;
  loop
    n := n + 1;
    if s.max_sessions is not null and n > s.max_sessions then stop_status := 'ended'; exit; end if;
    d := private.series_date(s.first_date, s.repeats, n);
    if s.ends_on is not null and d > s.ends_on then stop_status := 'ended'; exit; end if;
    exit when d > horizon;
    begin
      insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes,
        repeats, series_id, series_index, address, town, postcode, ask_for, platform, meeting_link, interpreter_preference, preferred_interpreter,
        funding_type, funding_id, atw_reference, organisation, po_number, invoice_email, client_id, booker_id, client_name, client_email, client_phone,
        deaf_person_name, contact_preference, interpreters_needed, notes, organisation_id)
      values (s.reference || '-' || n, src.source, 'requested', src.service, src.support_type, src.appointment_type, d, coalesce(src.start_time, s.start_time), src.duration_minutes,
        s.repeats, s.id, n, src.address, src.town, src.postcode, src.ask_for, src.platform, src.meeting_link,
        case when src.interpreter_id is not null and coalesce(src.preferred_interpreter, '') = '' then 'specific'::interpreter_pref else src.interpreter_preference end,
        coalesce(nullif(src.preferred_interpreter, ''), src.interpreter_name),
        src.funding_type, src.funding_id, src.atw_reference, src.organisation, src.po_number, src.invoice_email, src.client_id, src.booker_id, src.client_name, src.client_email, src.client_phone,
        src.deaf_person_name, src.contact_preference, src.interpreters_needed, src.notes, src.organisation_id);
    exception when others then
      stop_status := 'ended'; stop_why := left('Stopped before ' || to_char(d, 'FMDD Mon YYYY') || ': ' || sqlerrm, 500);
      exit;
    end;
    made := made + 1;
  end loop;
  perform set_config('clickbsl.skip_ack', prev_ack, true);
  update booking_series set generated = s.generated + made,
         status = coalesce(stop_status, status), stopped_reason = coalesce(stop_why, stopped_reason), updated_at = now()
   where id = s.id;
  return made;
end $$;

-- Turn a booking into the first session of a series and create the repeats.
create or replace function private.series_begin(p_booking uuid, p_repeats repeats, p_until date, p_count int) returns uuid
language plpgsql security definer set search_path to 'public' as $$
declare b bookings; sid uuid;
begin
  select * into b from bookings where id = p_booking;
  if b.id is null or b.series_id is not null or p_repeats is null or p_repeats = 'once' or b.start_date is null then return b.series_id; end if;
  if p_until is not null and p_until < b.start_date then raise exception 'The end date is before the first session'; end if;
  insert into booking_series (reference, repeats, first_date, start_time, ends_on, max_sessions, client_id, booker_id, organisation_id, created_by)
  values (b.reference, p_repeats, b.start_date, b.start_time, p_until, case when coalesce(p_count, 0) > 0 then least(p_count, 104) end,
          b.client_id, b.booker_id, b.organisation_id, (private.me()).id)
  returning id into sid;
  update bookings set series_id = sid, series_index = 1, repeats = p_repeats, repeat_until = p_until, repeat_count = p_count where id = b.id;
  perform private.series_extend(sid);
  return sid;
end $$;

-- Any booking inserted with repeats set (web form, CRM import, portals) starts its series straight away.
create or replace function private.bookings_series_after() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  perform private.series_begin(new.id, new.repeats, new.repeat_until, new.repeat_count);
  return null;
end $$;
drop trigger if exists t_bookings_series on public.bookings;
create trigger t_bookings_series after insert on public.bookings
  for each row when (new.repeats <> 'once' and new.series_id is null) execute function private.bookings_series_after();

-- Make an existing booking repeat. Staff, or the client / booker / org admin while it's still a request.
create or replace function public.start_series(p_booking uuid, p_repeats repeats, p_until date default null, p_count int default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare b bookings; sid uuid; s booking_series;
begin
  select * into b from bookings where id = p_booking;
  if b.id is null then raise exception 'booking not found'; end if;
  if not private.is_staff() then
    if b.client_id is distinct from (private.me()).id and b.booker_id is distinct from (private.me()).id
       and not (b.organisation_id is not null and b.organisation_id = private.my_org() and private.is_org_admin()) then raise exception 'booking not found'; end if;
    if b.status <> 'requested' then raise exception 'Ask the bookings team to make this booking repeat'; end if;
  end if;
  if b.series_id is not null then raise exception 'This booking is already part of a series'; end if;
  if b.status in ('cancelled', 'completed', 'timesheet_in', 'invoiced', 'paid') then raise exception 'This booking is % and can''t start a series', b.status; end if;
  if p_repeats is null or p_repeats = 'once' then raise exception 'Choose weekly, fortnightly or monthly'; end if;
  sid := private.series_begin(b.id, p_repeats, p_until, p_count);
  select * into s from booking_series where id = sid;
  return jsonb_build_object('series_id', sid, 'sessions', s.generated, 'status', s.status, 'stopped_reason', s.stopped_reason);
end $$;

-- Cancel this session and every later one, and stop the series.
create or replace function public.cancel_series(p_booking uuid, p_reason text default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare b bookings; x bookings; ids uuid[] := '{}'; late int := 0; staff boolean := private.is_staff();
begin
  select * into b from bookings where id = p_booking;
  if b.id is null or (not staff and b.client_id is distinct from (private.me()).id and b.booker_id is distinct from (private.me()).id
     and not (b.organisation_id is not null and b.organisation_id = private.my_org() and private.is_org_admin())) then raise exception 'booking not found'; end if;
  if b.series_id is null then raise exception 'This booking isn''t part of a series'; end if;
  perform 1 from booking_series where id = b.series_id for update;
  for x in select * from bookings where series_id = b.series_id and series_index >= coalesce(b.series_index, 1)
           and status not in ('cancelled', 'in_progress', 'completed', 'timesheet_in', 'invoiced', 'paid') order by series_index loop
    update bookings set status = 'cancelled', cancelled_at = now(), cancellation_reason = left(coalesce(nullif(btrim(p_reason), ''), 'Series cancelled'), 500) where id = x.id;
    ids := ids || x.id;
    if coalesce((select charge_total from bookings where id = x.id), 0) > 0 then late := late + 1; end if;
  end loop;
  update booking_series set status = case when coalesce(b.series_index, 1) <= 1 then 'cancelled' else 'ended' end,
         ends_on = case when coalesce(b.series_index, 1) <= 1 then ends_on else b.start_date - 1 end,
         cancelled_at = now(), cancellation_reason = left(coalesce(p_reason, ''), 500), updated_at = now()
   where id = b.series_id;
  perform private.series_quiet(ids, 'cancelled');
  return jsonb_build_object('cancelled', cardinality(ids), 'late', late);
end $$;

-- Staff: change this session and every later open one (and the sessions still to be created).
create or replace function public.staff_update_series(p_booking uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare b bookings; ids uuid[];
begin
  if not private.is_staff() then raise exception 'Only the bookings team can change a whole series'; end if;
  select * into b from bookings where id = p_booking;
  if b.id is null or b.series_id is null then raise exception 'This booking isn''t part of a series'; end if;
  if p ? 'start_time' and coalesce(p->>'start_time', '') !~ '^\d{1,2}:\d{2}$' then raise exception 'Start time should look like 14:30'; end if;
  with u as (
    update bookings set
      start_time = case when p ? 'start_time' then p->>'start_time' else start_time end,
      duration_minutes = case when p ? 'duration_minutes' then greatest((p->>'duration_minutes')::int, 15) else duration_minutes end,
      address = case when p ? 'address' then nullif(btrim(p->>'address'), '') else address end,
      town = case when p ? 'town' then nullif(btrim(p->>'town'), '') else town end,
      postcode = case when p ? 'postcode' then upper(nullif(btrim(p->>'postcode'), '')) else postcode end,
      ask_for = case when p ? 'ask_for' then nullif(btrim(p->>'ask_for'), '') else ask_for end,
      meeting_link = case when p ? 'meeting_link' then nullif(btrim(p->>'meeting_link'), '') else meeting_link end,
      notes = case when p ? 'notes' then nullif(btrim(p->>'notes'), '') else notes end
    where series_id = b.series_id and series_index >= coalesce(b.series_index, 1) and status in ('requested', 'offered', 'unfilled', 'confirmed')
    returning id)
  select array_agg(id) into ids from u;
  if p ? 'start_time' then update booking_series set start_time = p->>'start_time', updated_at = now() where id = b.series_id; end if;
  perform private.series_quiet(coalesce(ids, '{}'), 'amended', array['client', 'booker', 'interpreter', 'coworker']);
  return jsonb_build_object('changed', coalesce(cardinality(ids), 0));
end $$;

-- Staff: assign one person to this session and every later one that still needs someone. Sessions they can't do
-- (clash, unavailable, documents expire) are listed and left for offers.
create or replace function public.staff_assign_series(p_booking uuid, p_person uuid, p_note text default null)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare b bookings; x bookings; ok text[] := '{}'; ids uuid[] := '{}'; skipped jsonb := '[]';
begin
  if not private.is_staff() then raise exception 'Only the bookings team can assign directly'; end if;
  select * into b from bookings where id = p_booking;
  if b.id is null or b.series_id is null then raise exception 'This booking isn''t part of a series'; end if;
  for x in select * from bookings where series_id = b.series_id and series_index >= coalesce(b.series_index, 1)
           and status in ('requested', 'offered', 'unfilled', 'confirmed')
           and (interpreter_id is null or (interpreters_needed > 1 and coworker_id is null)) and p_person is distinct from interpreter_id
           order by series_index loop
    begin
      perform public.staff_assign(x.id, p_person, p_note);
      ok := ok || x.reference; ids := ids || x.id;
    exception when others then
      skipped := skipped || jsonb_build_object('reference', x.reference, 'date', x.start_date, 'why', sqlerrm);
    end;
  end loop;
  perform private.series_quiet(ids, 'confirmed');
  return jsonb_build_object('assigned', to_jsonb(ok), 'skipped', skipped);
end $$;

-- Nightly: top every active series up to the horizon.
create or replace function private.series_extend_all() returns int
language plpgsql security definer set search_path to 'public' as $$
declare r record; total int := 0;
begin
  for r in select id from booking_series where status = 'active' loop
    total := total + private.series_extend(r.id);
  end loop;
  return total;
end $$;

revoke all on function private.series_extend(uuid), private.series_begin(uuid, repeats, date, int), private.series_extend_all(), private.series_quiet(uuid[], text, text[]) from public, anon, authenticated;
revoke all on function public.start_series(uuid, repeats, date, int), public.cancel_series(uuid, text), public.staff_update_series(uuid, jsonb), public.staff_assign_series(uuid, uuid, text) from public, anon;
grant execute on function public.start_series(uuid, repeats, date, int), public.cancel_series(uuid, text), public.staff_update_series(uuid, jsonb), public.staff_assign_series(uuid, uuid, text) to authenticated;

select cron.unschedule('series-extend-nightly') where exists (select 1 from cron.job where jobname = 'series-extend-nightly');
select cron.schedule('series-extend-nightly', '10 3 * * *', 'select private.series_extend_all()');
