-- Client feedback, Help & support and BSL video support (16 Dec 2026)
-- Clients (and bookers) can:
--   * rate a past booking (1-5 stars, comment, optional BSL video)
--   * ask for help on a topic: start a live BSL video call with whoever on the team is online for that topic,
--     or send a BSL video message / written message.
-- Staff answer from the Bookings portal, where they switch themselves "Online for BSL support".
-- Additive only: new tables, functions and a private storage bucket. Nothing existing changes.

-- ---------- support settings (readable by every signed-in user, like the other app_settings) ----------
insert into public.app_settings (key, value) values ('support', jsonb_build_object(
  'topics', jsonb_build_array(
    jsonb_build_object('key', 'booking',  'label', 'A booking',             'blurb', 'Change, check or ask about a booking'),
    jsonb_build_object('key', 'funding',  'label', 'Access to Work and funding', 'blurb', 'Your award, budget or paperwork'),
    jsonb_build_object('key', 'payments', 'label', 'Invoices and payments', 'blurb', 'Bills, plans and Pay As You Go'),
    jsonb_build_object('key', 'tech',     'label', 'App or tech help',      'blurb', 'Signing in, video calls, the app'),
    jsonb_build_object('key', 'other',    'label', 'Something else',        'blurb', 'Anything else, including complaints')
  ),
  'email', 'team@clickbsl.co.uk',
  'whatsapp', '',
  'hours_note', 'The team is usually online on weekdays during office hours.',
  'wait_seconds', 180,
  'video_max_seconds', 180
)) on conflict (key) do nothing;

-- ---------- who is online for live BSL support ----------
create table if not exists public.support_agents (
  person_id uuid primary key references public.people(id) on delete cascade,
  online boolean not null default false,
  topics text[] not null default array['booking','funding','payments','tech','other'],
  last_seen timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.support_agents enable row level security;
create policy support_agents_staff on public.support_agents for all to authenticated
  using (private.is_staff()) with check (private.is_staff());
grant select on public.support_agents to authenticated; -- this project doesn't grant table access by default

-- ---------- requests: feedback, messages and live calls ----------
create table if not exists public.support_requests (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('feedback', 'message', 'live_call')),
  person_id uuid not null references public.people(id) on delete cascade,
  booking_id uuid references public.bookings(id) on delete set null,
  topic text,
  rating int check (rating between 1 and 5),
  message text,
  video_path text,
  reply_by text check (reply_by in ('email', 'sms', 'whatsapp', 'bsl_video')),
  source text not null default 'portal' check (source in ('portal', 'app')),
  status text not null default 'new' check (status in ('new', 'waiting', 'answered', 'missed', 'in_progress', 'closed')),
  handled_by uuid references public.people(id),
  answered_at timestamptz,
  room_name text,
  room_url text,
  staff_note text,
  closed_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists support_requests_one_feedback on public.support_requests (booking_id, person_id) where kind = 'feedback';
create index if not exists support_requests_open on public.support_requests (status, created_at) where status in ('new', 'waiting', 'answered', 'in_progress');
alter table public.support_requests enable row level security;
create policy support_requests_read on public.support_requests for select to authenticated
  using (person_id = (private.me()).id or private.is_staff());
grant select on public.support_requests to authenticated; -- writes go through the functions below
-- all writes go through the functions below

-- realtime, so the waiting client sees "answered" straight away
do $$ begin
  alter publication supabase_realtime add table public.support_requests;
exception when others then null; end $$;

-- ---------- private bucket for BSL videos (feedback and messages) ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('bsl-videos', 'bsl-videos', false, 52428800, array['video/webm', 'video/mp4', 'video/quicktime', 'video/x-matroska', 'video/3gpp'])
on conflict (id) do nothing;
create policy bsl_videos_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'bsl-videos' and (storage.foldername(name))[1] = (auth.uid())::text);
create policy bsl_videos_read on storage.objects for select to authenticated
  using (bucket_id = 'bsl-videos' and ((storage.foldername(name))[1] = (auth.uid())::text or private.is_staff()));

-- ---------- who is online now (clients see first names only) ----------
create or replace function public.support_online()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('first_name', p.first_name, 'topics', a.topics)), '[]'::jsonb)
  from support_agents a join people p on p.id = a.person_id
  where a.online and a.last_seen > now() - interval '3 minutes';
$$;
grant execute on function public.support_online() to authenticated;

-- ---------- client: send feedback, a message, or start a live call ----------
create or replace function public.submit_support_request(p jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare me people; b bookings; k text := p->>'kind'; v text := nullif(p->>'video_path', ''); rid uuid;
begin
  select * into me from people where auth_user_id = auth.uid();
  if me.id is null then raise exception 'Please sign in first'; end if;
  if k not in ('feedback', 'message', 'live_call') then raise exception 'Unknown request type'; end if;
  if v is not null and split_part(v, '/', 1) <> auth.uid()::text then raise exception 'That video was not uploaded by you'; end if;
  if nullif(p->>'booking_id', '') is not null then
    select * into b from bookings where id = (p->>'booking_id')::uuid;
    if b.id is null or not coalesce(b.client_id = me.id or b.booker_id = me.id
       or (b.organisation_id is not null and b.organisation_id = me.organisation_id and coalesce(me.org_admin, false)), false) then
      raise exception 'Booking not found';
    end if;
  end if;

  if k = 'feedback' then
    if b.id is null then raise exception 'Choose the booking you want to give feedback on'; end if;
    if b.status = 'cancelled' then raise exception 'That booking was cancelled'; end if;
    if coalesce(b.starts_at, b.start_date::timestamptz) > now() then raise exception 'You can give feedback once the booking has happened'; end if;
    if nullif(p->>'rating', '') is null then raise exception 'Choose a star rating'; end if;
    insert into support_requests (kind, person_id, booking_id, rating, message, video_path, source, topic)
    values ('feedback', me.id, b.id, (p->>'rating')::int, left(nullif(p->>'message', ''), 4000), v, coalesce(nullif(p->>'source', ''), 'portal'), 'feedback')
    on conflict (booking_id, person_id) where kind = 'feedback'
    do update set rating = excluded.rating, message = excluded.message, video_path = coalesce(excluded.video_path, support_requests.video_path),
                  status = 'new', created_at = now()
    returning id into rid;
    return rid;
  end if;

  if k = 'message' and nullif(p->>'message', '') is null and v is null then
    raise exception 'Write a message or add a BSL video';
  end if;
  if k = 'live_call' then
    -- one live call at a time
    update support_requests set status = 'missed', closed_at = now()
      where person_id = me.id and kind = 'live_call' and status = 'waiting';
  end if;
  insert into support_requests (kind, person_id, booking_id, topic, message, video_path, reply_by, source, status)
  values (k, me.id, b.id, coalesce(nullif(p->>'topic', ''), 'other'), left(nullif(p->>'message', ''), 4000), v,
          nullif(p->>'reply_by', ''), coalesce(nullif(p->>'source', ''), 'portal'), case when k = 'live_call' then 'waiting' else 'new' end)
  returning id into rid;
  return rid;
end $$;
grant execute on function public.submit_support_request(jsonb) to authenticated;

-- client stops waiting for a live call (or turns it into a message)
create or replace function public.support_stop_waiting(p_id uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  update support_requests set status = 'missed', closed_at = now()
   where id = p_id and kind = 'live_call' and status = 'waiting'
     and person_id = (select id from people where auth_user_id = auth.uid());
end $$;
grant execute on function public.support_stop_waiting(uuid) to authenticated;

-- ---------- staff ----------
create or replace function public.support_set_online(p_online boolean, p_topics text[] default null)
returns void language plpgsql security definer set search_path = public as $$
declare me uuid := (select id from people where auth_user_id = auth.uid());
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  insert into support_agents (person_id, online, last_seen, topics)
  values (me, p_online, now(), coalesce(p_topics, array['booking','funding','payments','tech','other']))
  on conflict (person_id) do update set online = excluded.online, last_seen = now(), updated_at = now(),
    topics = coalesce(p_topics, support_agents.topics);
end $$;
grant execute on function public.support_set_online(boolean, text[]) to authenticated;

-- staff heartbeat while the Bookings portal is open (keeps "online" honest if a tab is closed)
create or replace function public.support_heartbeat()
returns void language sql security definer set search_path = public as $$
  update support_agents set last_seen = now() where person_id = (select id from people where auth_user_id = auth.uid()) and private.is_staff();
$$;
grant execute on function public.support_heartbeat() to authenticated;

-- staff answers a waiting live call (first to answer gets it)
create or replace function public.support_answer(p_id uuid)
returns text language plpgsql security definer set search_path = public as $$
declare me uuid := (select id from people where auth_user_id = auth.uid()); n int;
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  update support_requests set status = 'answered', handled_by = me, answered_at = now()
   where id = p_id and kind = 'live_call' and status = 'waiting';
  get diagnostics n = row_count;
  if n = 0 then raise exception 'Someone else has answered this call, or the client stopped waiting'; end if;
  return 'answered';
end $$;
grant execute on function public.support_answer(uuid) to authenticated;

-- staff moves a request on: in_progress / closed, with an internal note
create or replace function public.support_update(p_id uuid, p_status text, p_note text default null)
returns void language plpgsql security definer set search_path = public as $$
declare me uuid := (select id from people where auth_user_id = auth.uid());
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  if p_status not in ('in_progress', 'closed', 'new') then raise exception 'Unknown status'; end if;
  update support_requests set status = p_status, handled_by = coalesce(handled_by, me),
    staff_note = coalesce(nullif(p_note, ''), staff_note),
    closed_at = case when p_status = 'closed' then now() else null end
   where id = p_id;
end $$;
grant execute on function public.support_update(uuid, text, text) to authenticated;
