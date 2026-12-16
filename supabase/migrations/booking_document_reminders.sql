-- Booking reminders 7 days, 48 hours and 15 minutes ("join now") before, and reminders to interpreters/CSWs
-- before their NRCPD, DBS or insurance runs out (16 Dec 2026).
-- Uses the same outbox (public.messages) and sender (send-messages) as the other booking messages, so it follows
-- app_settings.messages.mode: in 'test' only the test addresses get anything; everyone else's are held.
--
-- Settings (app_settings.messages):
--   reminder_minutes          minutes before a booking: [10080, 2880, 15] = 7 days, 48 hours, join now.
--                             Replaces reminder_hours (still read if reminder_minutes is missing).
--                             Under 60 minutes counts as "join now": remote bookings only, never in-person.
--   document_reminder_days    days before a document expires: [60, 30, 7, 0]. 0 = the day it expires.
--                             Someone who misses a step (e.g. added with 20 days left) gets the nearest one only.

-- 1. settings
update public.app_settings
   set value = value || jsonb_build_object('reminder_minutes', jsonb_build_array(10080, 2880, 15), 'document_reminder_days', jsonb_build_array(60, 30, 7, 0))
 where key = 'messages' and not (value ? 'reminder_minutes');

-- 2. reminders in minutes; document reminders have no booking
alter table public.messages add column if not exists minutes_before int;

drop function if exists private.queue_message(public.bookings, text, uuid, text, text, text, text, timestamptz, int, jsonb);
create or replace function private.queue_message(b public.bookings, p_role text, p_person uuid, p_name text, p_email text, p_phone text,
  p_kind text, p_at timestamptz, p_hours int default null, p_detail jsonb default null, p_minutes int default null)
returns void language sql security definer set search_path to 'public' as $$
  insert into messages (booking_id, person_id, role, kind, hours_before, minutes_before, to_name, to_email, to_phone, send_at, detail, dedupe_key)
  values (b.id, p_person, p_role, p_kind, coalesce(p_hours, case when p_minutes % 60 = 0 then p_minutes / 60 end), p_minutes,
          p_name, p_email, p_phone, p_at, p_detail,
          b.id || ':' || coalesce(p_person::text, p_email, p_phone) || ':' || p_kind || ':' ||
          case when p_kind = 'reminder' then coalesce(p_minutes::text || 'm', p_hours::text) || ':' || extract(epoch from b.starts_at)::bigint
               else extract(epoch from now())::bigint::text end)
  -- a reminder cancelled by re-planning (e.g. the interpreter changed but the time didn't) comes back to life
  on conflict (dedupe_key) do update set status = 'scheduled', error = null, send_at = excluded.send_at,
     to_name = excluded.to_name, to_email = excluded.to_email, to_phone = excluded.to_phone
   where messages.kind = 'reminder' and messages.status = 'cancelled' $$;

create or replace function private.plan_reminders(b public.bookings) returns void
language plpgsql security definer set search_path to 'public' as $$
declare r record; mb int; cfg jsonb := coalesce((select value from app_settings where key = 'messages'), '{}'); list jsonb;
begin
  update messages set status = 'cancelled' where booking_id = b.id and kind = 'reminder' and status = 'scheduled';
  if b.status not in ('confirmed', 'in_progress') or b.starts_at is null or b.service = 'on_demand' then return; end if;
  list := coalesce(cfg->'reminder_minutes',
                   (select jsonb_agg((h::int) * 60) from jsonb_array_elements_text(coalesce(cfg->'reminder_hours', '[24,2]')) h));
  for r in select * from private.booking_recipients(b) loop
    for mb in select jsonb_array_elements_text(list)::int loop
      continue when mb < 60 and b.service = 'onsite';                   -- "join now" is for remote sessions
      if b.starts_at - make_interval(mins => mb) > now() then
        perform private.queue_message(b, r.role, r.person_id, r.name, r.email, r.phone, 'reminder',
                                      b.starts_at - make_interval(mins => mb), null, null, mb);
      end if;
    end loop;
  end loop;
end $$;

-- staff can change both lists from the Bookings page (set_messages_settings already logs every change)
create or replace function public.set_messages_settings(p jsonb) returns jsonb
language plpgsql security definer set search_path to 'public' as $$
declare cur jsonb; nxt jsonb;
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  select value into cur from app_settings where key = 'messages';
  nxt := cur;
  if p ? 'mode' then
    if p->>'mode' not in ('off', 'test', 'live') then raise exception 'mode must be off, test or live'; end if;
    nxt := jsonb_set(nxt, '{mode}', to_jsonb(p->>'mode'));
  end if;
  if p ? 'test_recipients' then nxt := jsonb_set(nxt, '{test_recipients}', p->'test_recipients'); end if;
  if p ? 'reminder_hours' then nxt := jsonb_set(nxt, '{reminder_hours}', p->'reminder_hours'); end if;
  if p ? 'reminder_minutes' then
    if jsonb_typeof(p->'reminder_minutes') <> 'array' or exists (select 1 from jsonb_array_elements(p->'reminder_minutes') x where jsonb_typeof(x) <> 'number' or x::numeric <= 0 or x::numeric > 43200)
      then raise exception 'reminder_minutes must be a list of minutes between 1 and 43200'; end if;
    nxt := jsonb_set(nxt, '{reminder_minutes}', p->'reminder_minutes');
  end if;
  if p ? 'document_reminder_days' then
    if jsonb_typeof(p->'document_reminder_days') <> 'array' or exists (select 1 from jsonb_array_elements(p->'document_reminder_days') x where jsonb_typeof(x) <> 'number' or x::numeric < 0 or x::numeric > 365)
      then raise exception 'document_reminder_days must be a list of days between 0 and 365'; end if;
    nxt := jsonb_set(nxt, '{document_reminder_days}', p->'document_reminder_days');
  end if;
  if p ? 'channels' then nxt := jsonb_set(nxt, '{channels}', coalesce(cur->'channels', '{}') || (p->'channels')); end if;
  update app_settings set value = nxt where key = 'messages';
  insert into settings_history (key, old_value, new_value, changed_by) values ('messages', cur, nxt, (private.me()).id);
  return nxt;
end $$;

-- 3. document expiry reminders, planned once a day and sent at 9am UK time
create or replace function private.plan_document_reminders() returns int
language plpgsql security definer set search_path to 'public' as $$
declare cfg jsonb := coalesce((select value from app_settings where key = 'messages'), '{}');
        steps int[]; d record; step int; n int := 0; nine timestamptz;
begin
  if coalesce(cfg->>'mode', 'test') = 'off' then return 0; end if;
  select array_agg(x::int order by x::int) into steps from jsonb_array_elements_text(coalesce(cfg->'document_reminder_days', '[60,30,7,0]')) x;
  if steps is null then return 0; end if;
  nine := greatest(now(), (current_date + time '09:00') at time zone 'Europe/London');
  for d in
    select p.id, trim(concat_ws(' ', p.first_name, p.last_name)) as name, p.email, p.phone, x.doc, x.expiry, x.expiry - current_date as days_left
      from people p
      cross join lateral (values ('nrcpd', p.nrcpd_expiry), ('dbs', p.dbs_expiry), ('insurance', p.insurance_expiry)) x(doc, expiry)
     where 'interpreter' = any(p.roles)
       and x.expiry is not null
       and x.expiry between current_date - 1 and current_date + steps[array_length(steps, 1)]
       and coalesce(p.email, p.phone) is not null
  loop
    -- the nearest step they've reached (e.g. 20 days left -> the 30-day reminder), once per document and expiry date
    select min(s) into step from unnest(steps) s where s >= greatest(d.days_left, 0);
    continue when step is null;
    insert into messages (booking_id, person_id, role, kind, to_name, to_email, to_phone, send_at, detail, dedupe_key)
    values (null, d.id, 'interpreter', 'document', d.name, d.email, d.phone, nine,
            jsonb_build_object('doc', d.doc, 'expiry', d.expiry, 'days', step),
            'doc:' || d.id || ':' || d.doc || ':' || d.expiry || ':' || step)
    on conflict (dedupe_key) do nothing;
    if found then n := n + 1; end if;
  end loop;
  -- a renewal accepted since a reminder was queued: drop it
  update messages m set status = 'cancelled', error = 'Document renewed'
    from people p
   where m.kind = 'document' and m.status = 'scheduled' and p.id = m.person_id
     and (case m.detail->>'doc' when 'nrcpd' then p.nrcpd_expiry when 'dbs' then p.dbs_expiry else p.insurance_expiry end) is distinct from (m.detail->>'expiry')::date;
  return n;
end $$;

select cron.unschedule('document-reminders-daily') where exists (select 1 from cron.job where jobname = 'document-reminders-daily');
select cron.schedule('document-reminders-daily', '7 6 * * *', $$ select private.plan_document_reminders() $$);

-- 4. bookings already confirmed get the new reminders (only ones still in the future are queued)
do $$ declare b public.bookings; begin
  for b in select * from public.bookings where status in ('confirmed', 'in_progress') and starts_at > now() loop
    perform private.plan_reminders(b);
  end loop;
end $$;
