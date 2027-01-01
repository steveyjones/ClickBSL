-- Extra details staff hold about a worker or a client that have no box of their own on people or funding_accounts.
-- Its own table so only office staff can read it: people rows can also be read by the person and by organisation admins.
-- Nothing here triggers a message or goes to the CRM. No data here: details are loaded separately and must never be committed.
create table if not exists public.person_details (
  person_id          uuid primary key references public.people(id) on delete cascade,
  -- workers
  availability       text check (length(availability) <= 500),
  work_areas         text check (length(work_areas) <= 500),
  dbs_update_service text check (dbs_update_service in ('yes', 'no')),
  dbs_level          text check (length(dbs_level) <= 100),
  referees           text check (length(referees) <= 1000),
  -- clients
  job_title          text check (length(job_title) <= 200),
  workplace_address  text check (length(workplace_address) <= 500),
  manager_phone      text check (length(manager_phone) <= 50),
  second_manager     text check (length(second_manager) <= 500),
  -- both
  notes              text check (length(notes) <= 2000),
  updated_at         timestamptz not null default now(),
  updated_by         uuid references public.people(id) on delete set null
);
create or replace function private.person_details_touch() returns trigger language plpgsql security definer set search_path to 'public' as $$
begin new.updated_at := now(); new.updated_by := coalesce((private.me()).id, new.updated_by); return new; end $$;
drop trigger if exists t_person_details on public.person_details;
create trigger t_person_details before insert or update on public.person_details for each row execute function private.person_details_touch();

alter table public.person_details enable row level security;
revoke all on public.person_details from anon, authenticated;
grant select, insert, update on public.person_details to authenticated;
drop policy if exists person_details_staff on public.person_details;
create policy person_details_staff on public.person_details for all to authenticated using (private.is_staff()) with check (private.is_staff());
notify pgrst, 'reload schema';
