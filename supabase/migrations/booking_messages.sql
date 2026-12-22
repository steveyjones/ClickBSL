-- Booking messages by email, SMS, WhatsApp and app push (3 Dec 2026).
-- An outbox (public.messages) is filled by triggers on bookings; the send-messages function sends what's due
-- every 2 minutes through the CRM (email / SMS / WhatsApp) and Expo (push), and falls back down the channels if one fails.
-- Settings: app_settings.messages. mode 'test' only sends to test_recipients; 'live' sends to everyone; 'off' sends nothing.

alter type public.contact_pref add value if not exists 'whatsapp';

insert into public.app_settings (key, value) values ('messages', jsonb_build_object(
  'mode', 'test',
  'test_recipients', jsonb_build_array('steve@clickmovements.com'),
  'reminder_hours', jsonb_build_array(24, 2),
  'channels', jsonb_build_object('email', true, 'sms', true, 'whatsapp', true, 'push', true),
  'email_copy', true,          -- confirmations, changes and cancellations also go by email when the main channel is SMS/WhatsApp
  'acknowledge_requests', true  -- "we've got your request" for bookings made in the app or portals (the web form has its own CRM email)
)) on conflict (key) do nothing;

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid references public.bookings(id) on delete cascade,
  person_id uuid references public.people(id) on delete set null,
  role text not null,                 -- client | booker | interpreter | coworker
  kind text not null,                 -- requested | confirmed | amended | cancelled | reminder
  hours_before int,                   -- for reminders
  channel text,                       -- chosen at send time unless set: email | sms | whatsapp | push
  to_name text, to_email text, to_phone text,
  send_at timestamptz not null default now(),
  status text not null default 'scheduled', -- scheduled | sending | sent | failed | cancelled | held
  attempts int not null default 0,
  sent_via text[],                    -- channels that actually went
  error text,
  detail jsonb,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  dedupe_key text unique
);
create index if not exists messages_due on public.messages (send_at) where status = 'scheduled';
create index if not exists messages_booking on public.messages (booking_id);
alter table public.messages enable row level security;
drop policy if exists messages_staff on public.messages;
create policy messages_staff on public.messages for select to authenticated using (private.is_staff());

-- who should hear about a booking
create or replace function private.booking_recipients(b public.bookings)
returns table(role text, person_id uuid, name text, email text, phone text)
language sql stable security definer set search_path to 'public' as $$
  select 'client', c.id, coalesce(nullif(trim(concat_ws(' ', c.first_name, c.last_name)), ''), b.client_name, b.deaf_person_name),
         coalesce(c.email, b.client_email), coalesce(c.phone, b.client_phone)
    from (select 1) x left join people c on c.id = b.client_id
   where coalesce(c.email, b.client_email, c.phone, b.client_phone) is not null
  union all
  select 'booker', k.id, trim(concat_ws(' ', k.first_name, k.last_name)), k.email, k.phone
    from people k where k.id = b.booker_id and k.id is distinct from b.client_id
  union all
  select case when p.id = b.interpreter_id then 'interpreter' else 'coworker' end, p.id, trim(concat_ws(' ', p.first_name, p.last_name)), p.email, p.phone
    from people p where p.id in (b.interpreter_id, b.coworker_id)
$$;

create or replace function private.queue_message(b public.bookings, p_role text, p_person uuid, p_name text, p_email text, p_phone text,
  p_kind text, p_at timestamptz, p_hours int default null, p_detail jsonb default null)
returns void language sql security definer set search_path to 'public' as $$
  insert into messages (booking_id, person_id, role, kind, hours_before, to_name, to_email, to_phone, send_at, detail, dedupe_key)
  values (b.id, p_person, p_role, p_kind, p_hours, p_name, p_email, p_phone, p_at, p_detail,
          b.id || ':' || coalesce(p_person::text, p_email, p_phone) || ':' || p_kind || ':' ||
          case when p_kind = 'reminder' then p_hours || ':' || extract(epoch from b.starts_at)::bigint else extract(epoch from now())::bigint::text end)
  on conflict (dedupe_key) do nothing $$;

create or replace function private.plan_reminders(b public.bookings) returns void
language plpgsql security definer set search_path to 'public' as $$
declare r record; h int; hrs jsonb := coalesce((select value->'reminder_hours' from app_settings where key = 'messages'), '[24,2]');
begin
  update messages set status = 'cancelled' where booking_id = b.id and kind = 'reminder' and status = 'scheduled';
  if b.status not in ('confirmed', 'in_progress') or b.starts_at is null or b.service = 'on_demand' then return; end if;
  for r in select * from private.booking_recipients(b) loop
    for h in select jsonb_array_elements_text(hrs)::int loop
      if b.starts_at - make_interval(hours => h) > now() then
        perform private.queue_message(b, r.role, r.person_id, r.name, r.email, r.phone, 'reminder', b.starts_at - make_interval(hours => h), h);
      end if;
    end loop;
  end loop;
end $$;

create or replace function private.booking_messages_inner(p_op text, nb public.bookings, ob public.bookings) returns void
language plpgsql security definer set search_path to 'public' as $$
declare r record; cfg jsonb := coalesce((select value from app_settings where key = 'messages'), '{}'); changes text[] := '{}';
begin
  if coalesce(cfg->>'mode', 'test') = 'off' then return; end if;
  if p_op = 'INSERT' then
    if nb.source <> 'web_form' and coalesce((cfg->>'acknowledge_requests')::boolean, true) and nb.status = 'requested' then
      for r in select * from private.booking_recipients(nb) where role in ('client', 'booker') loop
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'requested', now());
      end loop;
    end if;
    if nb.status = 'confirmed' then perform private.plan_reminders(nb); end if;
    return;
  end if;

  -- cancelled
  if nb.status = 'cancelled' and ob.status is distinct from 'cancelled' then
    update messages set status = 'cancelled' where booking_id = nb.id and status = 'scheduled';
    for r in select * from private.booking_recipients(ob) loop
      if r.role in ('client', 'booker') or ob.status in ('confirmed', 'in_progress') then
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'cancelled', now());
      end if;
    end loop;
    return;
  end if;

  -- newly confirmed (an interpreter/CSW accepted, or staff confirmed)
  if nb.status = 'confirmed' and ob.status is distinct from 'confirmed' then
    for r in select * from private.booking_recipients(nb) where role in ('client', 'booker') loop
      perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'confirmed', now());
    end loop;
    perform private.plan_reminders(nb);
    return;
  end if;

  -- changes to a confirmed booking
  if nb.status in ('confirmed', 'in_progress') and ob.status in ('confirmed', 'in_progress') then
    if nb.starts_at is distinct from ob.starts_at then changes := array_append(changes, 'time'); end if;
    if nb.duration_minutes is distinct from ob.duration_minutes then changes := array_append(changes, 'length'); end if;
    if (nb.address, nb.town, nb.postcode, nb.ask_for) is distinct from (ob.address, ob.town, ob.postcode, ob.ask_for) then changes := array_append(changes, 'place'); end if;
    if (nb.platform, nb.meeting_link) is distinct from (ob.platform, ob.meeting_link) then changes := array_append(changes, 'link'); end if;
    if (nb.interpreter_id, nb.coworker_id) is distinct from (ob.interpreter_id, ob.coworker_id) then changes := array_append(changes, 'professional'); end if;
    if cardinality(changes) > 0 then
      for r in select * from private.booking_recipients(nb) loop
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'amended', now(), null, jsonb_build_object('changes', changes));
      end loop;
      -- someone taken off the job hears it's no longer theirs
      for r in select * from private.booking_recipients(ob) o where o.role in ('interpreter', 'coworker') and o.person_id not in (select x.person_id from private.booking_recipients(nb) x where x.person_id is not null) loop
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'cancelled', now(), null, jsonb_build_object('removed', true));
      end loop;
      if changes && array['time', 'professional'] then perform private.plan_reminders(nb); end if;
    end if;
  end if;
  return;
end $$;

-- messages must never stop a booking from saving: problems are logged instead
create or replace function private.booking_messages() returns trigger
language plpgsql security definer set search_path to 'public' as $$
begin
  begin
    perform private.booking_messages_inner(tg_op, new, case when tg_op = 'UPDATE' then old end);
  exception when others then
    insert into sync_log (direction, object, platform_id, ok, error) values ('to_ghl', 'messages', new.id, false, left(sqlerrm, 500));
  end;
  return new;
end $$;

drop trigger if exists t_booking_messages on public.bookings;
create trigger t_booking_messages after insert or update on public.bookings
  for each row execute function private.booking_messages();

-- staff: resend a failed message, or send a held one (test mode) for real
create or replace function public.message_retry(p_id uuid) returns void
language plpgsql security definer set search_path to 'public' as $$
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  update messages set status = 'scheduled', send_at = now(), error = null, detail = coalesce(detail, '{}') || jsonb_build_object('force', status = 'held')
   where id = p_id and status in ('failed', 'held');
end $$;
revoke all on function public.message_retry(uuid) from public, anon;
grant execute on function public.message_retry(uuid) to authenticated;

-- send what's due every 2 minutes
select cron.unschedule('send-messages') where exists (select 1 from cron.job where jobname = 'send-messages');
select cron.schedule('send-messages', '*/2 * * * *',
  $$ select private.call_fn('send-messages', '{}'::jsonb) where exists (select 1 from public.messages where status = 'scheduled' and send_at <= now()) $$);

-- Applied separately (3 Dec): booking_messages_claim_unstick (public.claim_messages, service role only, re-queues
-- anything stuck in 'sending' for 15 min) and messages_settings_rpc (public.set_messages_settings, staff only, logged).
