-- The bookings team is alerted when a client cancels a booking (22 Dec 2026, asked for in testing).
-- Applies to cancellations made by the client, their booker or an organisation admin (My Bookings, organisation dashboard, app).
-- Cancellations made by the team (staff_cancel_booking) don't alert anyone: they already know.
--
--   * Email to app_settings.messages.staff_alerts, the same list that hears about client changes. Test mode rules apply.
--   * A line in the "Changed by clients" card on the Bookings dashboard (public.booking_changes, outcome 'cancelled') until someone clicks Got it.
--   * Cancelling the rest of a series gives one alert, not one per session.
-- Both say who was booked, whether the system has queued them a message, and who still needs telling:
-- people on a booking that wasn't confirmed yet, and anyone with an offer they hadn't answered.
-- Deploy supabase/functions/send-messages BEFORE applying this, or the team's email uses the client's wording.

create or replace function private.client_cancelled(p_ids uuid[], p_reason text)
returns void language plpgsql security definer set search_path to 'public' as $$
declare
  me people := private.me(); b bookings; r record;
  cfg jsonb := coalesce((select value from app_settings where key = 'messages'), '{}');
  who text := coalesce(nullif(trim(concat_ws(' ', me.first_name, me.last_name)), ''), 'The client');
  reason text := left(nullif(btrim(coalesce(p_reason, '')), ''), 500);
  told uuid[]; tell uuid[]; offered uuid[]; chg numeric; last_date date;
begin
  if coalesce(cardinality(p_ids), 0) = 0 then return; end if;
  if reason = 'Cancelled in app' then reason := null; end if; -- the app's fixed text, not the client's own words
  select * into b from bookings where id = any(p_ids) order by starts_at nulls last, series_index limit 1;
  select coalesce(sum(charge_total), 0), max(start_date) into chg, last_date from bookings where id = any(p_ids);

  -- booked people: "told" only if a cancellation message was queued to them for every session they were on
  select coalesce(array_agg(pid) filter (where all_told), '{}'), coalesce(array_agg(pid) filter (where not all_told), '{}') into told, tell
    from (select x.pid, bool_and(exists (select 1 from messages m where m.booking_id = x.id and m.person_id = x.pid and m.kind = 'cancelled' and m.role in ('interpreter', 'coworker') and m.created_at >= now())) as all_told
            from (select k.id, unnest(array_remove(array[k.interpreter_id, k.coworker_id], null)) as pid from bookings k where k.id = any(p_ids)) x group by x.pid) y;
  select coalesce(array_agg(distinct interpreter_id), '{}') into offered from booking_offers
   where booking_id = any(p_ids) and status = 'sent' and (expires_at is null or expires_at > now()) and interpreter_id <> all (told || tell);

  -- clients and interpreters on the booking can read this row, so people who still need telling are ids only, and pay isn't in it
  insert into booking_changes (booking_id, changed_by, changed_by_name, changes, before, after, reason, outcome, released)
  values (b.id, me.id, who, '{cancelled}',
    jsonb_build_object('start_date', b.start_date, 'start_time', b.start_time, 'duration_minutes', b.duration_minutes, 'service', b.service, 'interpreter_name', b.interpreter_name, 'coworker_name', b.coworker_name),
    jsonb_build_object('status', 'cancelled', 'sessions', cardinality(p_ids), 'tell', to_jsonb(tell || offered)), reason, 'cancelled', told);

  if coalesce(cfg->>'mode', 'test') = 'off' then return; end if;
  for r in select distinct lower(btrim(e)) as email from jsonb_array_elements_text(coalesce(cfg->'staff_alerts', '[]')) e where btrim(e) <> '' loop
    perform private.queue_message(b, 'staff', null, 'Bookings team', r.email, null, 'cancelled', now(), null,
      jsonb_build_object('by', who, 'reason', reason, 'sessions', cardinality(p_ids), 'last_date', last_date, 'charge', chg,
        'soon', coalesce(b.starts_at < now() + interval '48 hours', false),
        'told', (select coalesce(jsonb_agg(private.person_name(x)), '[]') from unnest(told) x),
        'tell', (select coalesce(jsonb_agg(private.person_name(x)), '[]') from unnest(tell) x),
        'offered', (select coalesce(jsonb_agg(private.person_name(x)), '[]') from unnest(offered) x)));
  end loop;
exception when others then
  -- an alert problem must never stop a client cancelling
  insert into sync_log (direction, object, platform_id, ok, error) values ('to_ghl', 'messages', p_ids[1], false, left('client cancel alert: ' || sqlerrm, 500));
end $$;
revoke all on function private.client_cancelled(uuid[], text) from public, anon, authenticated;

-- unchanged apart from the alert
create or replace function public.cancel_booking(p_booking uuid, p_reason text)
returns text language plpgsql security definer set search_path to 'public' as $$
declare b bookings; c numeric;
begin
  select * into b from bookings where id = p_booking;
  if not found or (b.client_id is distinct from (private.me()).id and b.booker_id is distinct from (private.me()).id
     and not (b.organisation_id is not null and b.organisation_id = private.my_org() and private.is_org_admin())) then raise exception 'booking not found'; end if;
  if b.status in ('cancelled','completed','timesheet_in','invoiced','paid') then raise exception 'booking can no longer be cancelled'; end if;
  update bookings set status = 'cancelled', cancelled_at = now(), cancellation_reason = left(coalesce(p_reason,''), 500) where id = b.id;
  select charge_total into c from bookings where id = b.id;
  perform private.client_cancelled(array[b.id], p_reason);
  return case when coalesce(c, 0) > 0 then 'cancelled_late' else 'cancelled' end;
end $$;

-- unchanged apart from the alert (staff_cancel_booking also runs this; it sets clickbsl.cancel_staff, so no alert)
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
  if coalesce(current_setting('clickbsl.cancel_staff', true), '') <> 'on' then perform private.client_cancelled(ids, p_reason); end if;
  return jsonb_build_object('cancelled', cardinality(ids), 'late', late);
end $$;
