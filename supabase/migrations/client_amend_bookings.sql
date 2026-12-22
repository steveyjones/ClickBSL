-- Clients (and bookers / organisation admins) can change a booking themselves, not only cancel it (16 Dec 2026).
-- public.amend_booking(booking, changes) is called from My Bookings, the organisation portal and the app.
--
-- What happens to the interpreter / CSW already on the job:
--   * Small changes (video link or platform, who to ask for, notes, appointment type, a shorter session):
--     they stay booked and everyone gets a "Booking changed" message.
--   * Big changes (date or time, a longer session, in person <-> remote, a different address):
--     they're released and re-offered the job at the new time if they're still free and their documents still
--     cover the new date, so they can accept again with one tap. Anyone not free hears they're no longer needed.
--     The booking goes back to "Offered" (or "Requested") so it shows in the Bookings team's unfilled queue.
--   * Inside the late-cancellation window (customer card late_cancel_hours, 48 by default) with someone booked,
--     big changes and shorter sessions can't be made online: the client contacts the team (or cancels, charged).
-- Every change is logged in public.booking_changes, and the bookings team is emailed
-- (app_settings.messages.staff_alerts; test mode rules apply like any other message).

create table if not exists public.booking_changes (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references public.bookings(id) on delete cascade,
  changed_by uuid references public.people(id) on delete set null,
  changed_by_name text,
  changed_at timestamptz not null default now(),
  changes text[] not null,
  before jsonb not null,
  after jsonb not null,
  reason text,
  outcome text not null,            -- updated | reconfirm | requeued
  reoffered uuid[] not null default '{}',
  released uuid[] not null default '{}',
  seen_at timestamptz,              -- the bookings team ticked it off
  seen_by uuid references public.people(id) on delete set null
);
create index if not exists booking_changes_booking on public.booking_changes (booking_id, changed_at desc);
alter table public.booking_changes enable row level security;
drop policy if exists booking_changes_read on public.booking_changes;
create policy booking_changes_read on public.booking_changes for select to authenticated using (private.can_see_booking(booking_id));
drop policy if exists booking_changes_staff on public.booking_changes;
create policy booking_changes_staff on public.booking_changes for update to authenticated using (private.is_staff()) with check (private.is_staff());
revoke insert, delete on public.booking_changes from anon, authenticated;

-- who on the bookings team hears about client changes
update public.app_settings set value = value || jsonb_build_object('staff_alerts', jsonb_build_array('steve@clickmovements.com'))
 where key = 'messages' and not (value ? 'staff_alerts');

create or replace function public.amend_booking(p_booking uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  me people := private.me();
  b bookings; nb bookings;
  changes text[] := '{}';
  big boolean; shorter boolean; has_pro boolean; late boolean; hrs int;
  s timestamptz; e timestamptz; ns timestamptz;
  pro uuid;
  reoffered uuid[] := '{}'; released uuid[] := '{}';
  outcome text := 'updated';
  r record; ok boolean;
  reason text := left(nullif(btrim(coalesce(p->>'reason', '')), ''), 500);
  cfg jsonb := coalesce((select value from app_settings where key = 'messages'), '{}');
begin
  if me.id is null then raise exception 'Please sign in again'; end if;
  select * into b from bookings where id = p_booking for update;
  if not found or (b.client_id is distinct from me.id and b.booker_id is distinct from me.id
     and not (b.organisation_id is not null and b.organisation_id = private.my_org() and private.is_org_admin())) then
    raise exception 'booking not found'; end if;
  if b.status not in ('requested', 'offered', 'confirmed', 'unfilled') then
    raise exception 'This booking can no longer be changed online. Please contact the bookings team.'; end if;
  if b.service = 'on_demand' then raise exception 'On-demand calls can''t be changed.'; end if;
  if b.starts_at is not null and b.starts_at <= now() then
    raise exception 'This booking has already started. Please contact the bookings team.'; end if;

  -- the booking as it would be after the change (only keys sent are changed)
  nb := b;
  if p ? 'start_date' then nb.start_date := nullif(p->>'start_date', '')::date; end if;
  if p ? 'start_time' then nb.start_time := nullif(btrim(p->>'start_time'), ''); end if;
  if p ? 'duration_minutes' then nb.duration_minutes := (p->>'duration_minutes')::int; end if;
  if p ? 'service' then nb.service := (p->>'service')::service; end if;
  if p ? 'appointment_type' then nb.appointment_type := (p->>'appointment_type')::appointment_type; end if;
  if p ? 'address' then nb.address := nullif(btrim(p->>'address'), ''); end if;
  if p ? 'town' then nb.town := nullif(btrim(p->>'town'), ''); end if;
  if p ? 'postcode' then nb.postcode := nullif(upper(btrim(p->>'postcode')), ''); end if;
  if p ? 'ask_for' then nb.ask_for := nullif(btrim(p->>'ask_for'), ''); end if;
  if p ? 'platform' then nb.platform := nullif(p->>'platform', '')::platform; end if;
  if p ? 'meeting_link' then nb.meeting_link := nullif(btrim(p->>'meeting_link'), ''); end if;
  if p ? 'notes' then nb.notes := nullif(btrim(p->>'notes'), ''); end if;

  if nb.start_date is null or nb.start_time is null or nb.start_time !~ '^\d{1,2}:\d{2}$' then raise exception 'Please choose a date and time'; end if;
  ns := (nb.start_date::text || ' ' || nb.start_time || ':00')::timestamp at time zone 'Europe/London';
  if ns <= now() then raise exception 'The new date and time need to be in the future'; end if;
  if nb.duration_minutes is null or nb.duration_minutes < 15 or nb.duration_minutes > 720 then raise exception 'Please choose a length between 15 minutes and 12 hours'; end if;
  if nb.service not in ('onsite', 'remote') then raise exception 'Choose in person or remote'; end if;
  if nb.service = 'onsite' and coalesce(nb.address, nb.town, nb.postcode) is null then raise exception 'Please add the address for an in-person booking'; end if;
  if nb.service = 'remote' and nb.platform is null then nb.platform := 'clickbsl_video'; end if;

  if ns is distinct from b.starts_at then changes := array_append(changes, 'time'); end if;
  if nb.duration_minutes is distinct from b.duration_minutes then changes := array_append(changes, 'length'); end if;
  if nb.service is distinct from b.service then changes := array_append(changes, 'service'); end if;
  if (nb.address, nb.town, nb.postcode, nb.ask_for) is distinct from (b.address, b.town, b.postcode, b.ask_for) then changes := array_append(changes, 'place'); end if;
  if (nb.platform, nb.meeting_link) is distinct from (b.platform, b.meeting_link) then changes := array_append(changes, 'link'); end if;
  if nb.appointment_type is distinct from b.appointment_type then changes := array_append(changes, 'type'); end if;
  if nb.notes is distinct from b.notes then changes := array_append(changes, 'notes'); end if;
  if cardinality(changes) = 0 then raise exception 'Nothing has changed'; end if;

  has_pro := b.interpreter_id is not null or b.coworker_id is not null;
  shorter := nb.duration_minutes < b.duration_minutes;
  big := 'time' = any(changes) or 'service' = any(changes) or nb.duration_minutes > b.duration_minutes
         or (nb.service = 'onsite' and (nb.address, nb.town, nb.postcode) is distinct from (b.address, b.town, b.postcode));
  hrs := coalesce((private.customer_prices(b)->>'late_cancel_hours')::int, 48);
  late := has_pro and b.starts_at is not null and b.starts_at < now() + make_interval(hours => hrs);
  if late and (big or shorter) then
    raise exception 'This booking is less than % hours away and your % is booked, so the date, time, length, place or type can''t be changed online. Please contact the bookings team.',
      hrs, case when b.support_type = 'csw' then 'CSW' else 'interpreter' end;
  end if;

  if big and has_pro then
    -- release whoever is on it; re-offer to anyone still free and covered on the new date
    s := ns; e := ns + make_interval(mins => nb.duration_minutes);
    foreach pro in array array_remove(array[b.interpreter_id, b.coworker_id], null) loop
      ok := private.compliance_block(pro, nb.start_date, nb.support_type) is null
        and not exists (select 1 from bookings x where x.id <> b.id and pro in (x.interpreter_id, x.coworker_id) and x.status <> 'cancelled'
                         and x.starts_at < e and x.starts_at + make_interval(mins => coalesce(x.duration_minutes, 60)) > s)
        and not exists (select 1 from availability a where a.interpreter_id = pro and a.kind = 'unavailable' and a.starts_at < e and a.ends_at > s);
      if ok then
        -- alerted_at is set so the new-offer email doesn't also go: they get the "job changed" message instead
        update booking_offers set status = 'sent', responded_at = null, sent_at = now(), expires_at = ns, alerted_at = now(),
               reasons = coalesce(reasons, '{}') || ('Re-offered after the client changed the booking ' || to_char(now() at time zone 'Europe/London', 'DD Mon HH24:MI'))
         where booking_id = b.id and interpreter_id = pro;
        if not found then
          begin
            insert into booking_offers (booking_id, interpreter_id, status, sent_at, expires_at, alerted_at, reasons)
            values (b.id, pro, 'sent', now(), ns, now(), array['Re-offered after the client changed the booking']);
          exception when others then ok := false; end;
        end if;
      end if;
      if ok then reoffered := array_append(reoffered, pro); else released := array_append(released, pro); end if;
    end loop;
    outcome := case when cardinality(reoffered) > 0 then 'reconfirm' else 'requeued' end;
  end if;

  -- open offers for the old details now point at the new ones, and expire at the new start
  update booking_offers set expires_at = ns where booking_id = b.id and status = 'sent' and expires_at is not null;

  update bookings set start_date = nb.start_date, start_time = nb.start_time, duration_minutes = nb.duration_minutes, service = nb.service,
         appointment_type = nb.appointment_type, address = nb.address, town = nb.town, postcode = nb.postcode, ask_for = nb.ask_for,
         platform = nb.platform, meeting_link = nb.meeting_link, notes = nb.notes,
         interpreter_id = case when big and has_pro then null else interpreter_id end,
         coworker_id = case when big and has_pro then null else coworker_id end,
         interpreter_name = case when big and has_pro then null else interpreter_name end,
         interpreter_email = case when big and has_pro then null else interpreter_email end,
         coworker_name = case when big and has_pro then null else coworker_name end,
         status = case when big and has_pro then (case when cardinality(reoffered) > 0 then 'offered' else 'requested' end)::booking_status
                       when status = 'unfilled' then 'requested'::booking_status else status end
   where id = b.id returning * into nb;

  insert into booking_changes (booking_id, changed_by, changed_by_name, changes, before, after, reason, outcome, reoffered, released)
  values (b.id, me.id, nullif(trim(concat_ws(' ', me.first_name, me.last_name)), ''), changes,
    jsonb_build_object('start_date', b.start_date, 'start_time', b.start_time, 'duration_minutes', b.duration_minutes, 'service', b.service, 'appointment_type', b.appointment_type,
      'address', b.address, 'town', b.town, 'postcode', b.postcode, 'ask_for', b.ask_for, 'platform', b.platform, 'meeting_link', b.meeting_link, 'notes', b.notes,
      'status', b.status, 'interpreter_name', b.interpreter_name, 'coworker_name', b.coworker_name),
    jsonb_build_object('start_date', nb.start_date, 'start_time', nb.start_time, 'duration_minutes', nb.duration_minutes, 'service', nb.service, 'appointment_type', nb.appointment_type,
      'address', nb.address, 'town', nb.town, 'postcode', nb.postcode, 'ask_for', nb.ask_for, 'platform', nb.platform, 'meeting_link', nb.meeting_link, 'notes', nb.notes, 'status', nb.status),
    reason, outcome, reoffered, released);

  -- messages (the booking trigger already covers a confirmed booking that stays confirmed, for time/length/place/link changes)
  if coalesce(cfg->>'mode', 'test') <> 'off' then
    if not (b.status = 'confirmed' and nb.status = 'confirmed' and changes && array['time', 'length', 'place', 'link']) then
      for r in select * from private.booking_recipients(b) loop
        if r.role in ('client', 'booker') then
          perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'amended', now(), null,
            jsonb_build_object('changes', changes, 'reconfirm', big and has_pro));
        elsif r.person_id = any(reoffered) then
          perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'amended', now(), null,
            jsonb_build_object('changes', changes, 'reconfirm', true));
        elsif r.person_id = any(released) then
          perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'cancelled', now(), null,
            jsonb_build_object('removed', true, 'changed', true, 'changes', changes));
        elsif b.status = 'confirmed' then
          perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'amended', now(), null, jsonb_build_object('changes', changes));
        end if;
      end loop;
    end if;
    -- the bookings team
    for r in select jsonb_array_elements_text(coalesce(cfg->'staff_alerts', '[]')) as email loop
      perform private.queue_message(nb, 'staff', null, 'Bookings team', r.email, null, 'amended', now(), null,
        jsonb_build_object('changes', changes, 'outcome', outcome, 'by', coalesce(nullif(trim(concat_ws(' ', me.first_name, me.last_name)), ''), 'The client'),
          'reason', reason, 'before', jsonb_build_object('when', to_char(b.start_date, 'Dy DD Mon') || ' ' || coalesce(b.start_time, ''), 'minutes', b.duration_minutes,
          'service', b.service, 'place', concat_ws(', ', b.address, b.town, b.postcode), 'pro', concat_ws(' + ', b.interpreter_name, b.coworker_name)),
          'reoffered', (select coalesce(jsonb_agg(trim(concat_ws(' ', first_name, last_name))), '[]') from people where id = any(reoffered)),
          'released', (select coalesce(jsonb_agg(trim(concat_ws(' ', first_name, last_name))), '[]') from people where id = any(released))));
    end loop;
  end if;

  return jsonb_build_object('outcome', outcome, 'changes', changes, 'status', nb.status, 'reference', nb.reference);
end $$;
revoke all on function public.amend_booking(uuid, jsonb) from public, anon;
grant execute on function public.amend_booking(uuid, jsonb) to authenticated;

-- Applied 16 Dec (booking_changes_grants): the Bookings page reads this table and marks rows seen.
-- RLS above limits reads to people who can see the booking and updates to staff; only seen_at/seen_by can change.
grant select on public.booking_changes to authenticated;
grant update (seen_at, seen_by) on public.booking_changes to authenticated;
revoke truncate, references, trigger on public.booking_changes from anon, authenticated;
