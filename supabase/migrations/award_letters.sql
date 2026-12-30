-- Access to Work award letters, kept on the award in Finance (Steve, 30 Dec 2026: Finance only).
--  * Files live in the private 'award-letters' bucket. Only people with the finance or admin role, signed in with their
--    authenticator, can add or open one. The bookings team, clients, interpreters and organisations can't, and can't see that one exists.
--  * Every letter added and every letter opened is recorded. A file can only be fetched just after open_award_letter() has
--    recorded who is opening it, so the record can't be skipped by going to the storage directly.
--  * Letters are never replaced or deleted from the dashboard: a new one is added and the older ones stay.
--  * Nothing here is sent to the CRM, and the award's own details aren't changed.
-- No letters or client details here: this repository is public.

create table if not exists public.award_letters (
  id           uuid primary key default gen_random_uuid(),
  funding_id   uuid not null references public.funding_accounts(id), -- no cascade: an award with letters can't be deleted
  letter_date  date,                                                 -- null only for letters moved from the old CRM without one
  file_path    text not null unique,
  file_name    text not null,
  note         text,
  added_by     uuid references public.people(id),
  added_at     timestamptz not null default now()
);
create index if not exists award_letters_funding on public.award_letters (funding_id, letter_date desc);

create table if not exists public.award_letter_log (
  id        uuid primary key default gen_random_uuid(),
  letter_id uuid not null references public.award_letters(id),
  action    text not null check (action in ('added', 'opened')),
  by_id     uuid references public.people(id),
  by_name   text,
  at        timestamptz not null default now()
);
create index if not exists award_letter_log_letter on public.award_letter_log (letter_id, at desc);

alter table public.award_letters enable row level security;
alter table public.award_letter_log enable row level security;
-- read only, for finance; rows are written by the functions below and nobody signed in can change or remove them
revoke all on public.award_letters, public.award_letter_log from anon, authenticated;
grant select on public.award_letters, public.award_letter_log to authenticated;
drop policy if exists award_letters_finance on public.award_letters;
create policy award_letters_finance on public.award_letters for select to authenticated using (private.is_finance());
drop policy if exists award_letter_log_finance on public.award_letter_log;
create policy award_letter_log_finance on public.award_letter_log for select to authenticated using (private.is_finance());

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('award-letters', 'award-letters', false, 20971520, array['application/pdf', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'image/jpeg', 'image/png', 'image/webp', 'image/heic'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- True for two minutes after this person pressed Open on this letter.
create or replace function private.award_letter_opening(p_path text)
returns boolean language sql stable security definer set search_path to '' as $$
  select private.is_finance() and exists (
    select 1 from public.award_letters l join public.award_letter_log g on g.letter_id = l.id
    where l.file_path = p_path and g.action = 'opened' and g.by_id = (private.me()).id and g.at > now() - interval '2 minutes') $$;
revoke all on function private.award_letter_opening(text) from public, anon;
grant execute on function private.award_letter_opening(text) to authenticated;

drop policy if exists award_letters_upload on storage.objects;
create policy award_letters_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'award-letters' and (storage.foldername(name))[1] = (auth.uid())::text and private.is_finance());
drop policy if exists award_letters_open on storage.objects;
create policy award_letters_open on storage.objects for select to authenticated
  using (bucket_id = 'award-letters' and private.award_letter_opening(name));
-- no update or delete policy, so a stored letter can't be swapped or removed

create or replace function public.add_award_letter(p jsonb)
returns uuid language plpgsql security definer set search_path to 'public' as $$
declare m people; f uuid := nullif(p->>'funding_id', '')::uuid; d date := nullif(p->>'letter_date', '')::date;
        path text := nullif(p->>'file_path', ''); lid uuid;
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  select * into m from private.me();
  if not exists (select 1 from funding_accounts where id = f and funding_type = 'atw') then raise exception 'Choose an Access to Work award'; end if;
  if d is null then raise exception 'Add the date on the letter'; end if;
  if d > current_date then raise exception 'The letter''s date can''t be in the future'; end if;
  if path is null or split_part(path, '/', 1) <> auth.uid()::text
     or not exists (select 1 from storage.objects where bucket_id = 'award-letters' and name = path) then raise exception 'Upload the letter first'; end if;
  insert into award_letters (funding_id, letter_date, file_path, file_name, note, added_by)
  values (f, d, path, left(coalesce(nullif(btrim(p->>'file_name'), ''), 'Award letter'), 200), left(nullif(btrim(p->>'note'), ''), 500), m.id)
  returning id into lid;
  insert into award_letter_log (letter_id, action, by_id, by_name) values (lid, 'added', m.id, nullif(trim(concat_ws(' ', m.first_name, m.last_name)), ''));
  return lid;
end $$;

-- Records who is opening the letter, then says where the file is. The file itself can be fetched for the next two minutes.
create or replace function public.open_award_letter(p_id uuid)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare m people; l award_letters;
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  select * into m from private.me();
  select * into l from award_letters where id = p_id;
  if l.id is null then raise exception 'That letter wasn''t found'; end if;
  insert into award_letter_log (letter_id, action, by_id, by_name) values (l.id, 'opened', m.id, nullif(trim(concat_ws(' ', m.first_name, m.last_name)), ''));
  return jsonb_build_object('file_path', l.file_path, 'file_name', l.file_name);
end $$;

revoke all on function public.add_award_letter(jsonb), public.open_award_letter(uuid) from public, anon;
grant execute on function public.add_award_letter(jsonb), public.open_award_letter(uuid) to authenticated;
notify pgrst, 'reload schema';
