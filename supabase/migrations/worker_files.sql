-- Files staff hold about a worker that aren't checked documents: CVs, photos, qualifications, agreements.
-- DBS, insurance, NRCPD and right to work stay in compliance_documents / right_to_work_checks.
-- The files sit in the private 'compliance' bucket. Staff only: workers can't read this table.
create table if not exists public.worker_files (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references public.people(id) on delete cascade,
  kind text not null check (kind in ('cv', 'photo', 'qualification', 'agreement', 'id', 'other')),
  file_path text not null unique,
  file_name text not null,
  added_at timestamptz not null default now(),
  added_by uuid references public.people(id)
);
create index if not exists worker_files_person on public.worker_files (person_id);
alter table public.worker_files enable row level security;
revoke all on public.worker_files from anon, authenticated;
grant select on public.worker_files to authenticated;
drop policy if exists worker_files_staff on public.worker_files;
create policy worker_files_staff on public.worker_files for select to authenticated using (private.is_staff());

-- Staff add a file for a worker. A DBS, insurance or NRCPD file also updates that date on their record, exactly as
-- accepting one in "Documents to check" does.
create or replace function public.staff_add_worker_file(p jsonb)
returns uuid language plpgsql security definer set search_path to 'public' as $$
declare pid uuid := nullif(p->>'person_id', '')::uuid; k text := p->>'kind'; path text := nullif(p->>'file_path', '');
        nm text := coalesce(nullif(btrim(left(p->>'file_name', 200)), ''), 'File'); e date := nullif(p->>'expiry', '')::date; w people; held date; fid uuid;
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  select * into w from people where id = pid and 'interpreter' = any(roles);
  if w.id is null then raise exception 'Choose an interpreter, CSW or note-taker'; end if;
  if path is null or split_part(path, '/', 1) is distinct from auth.uid()::text
     or not exists (select 1 from storage.objects where bucket_id = 'compliance' and name = path) then raise exception 'Upload the file first'; end if;
  if k in ('dbs', 'insurance', 'nrcpd') then
    if e is null then raise exception 'Add the expiry date'; end if;
    held := case k when 'dbs' then w.dbs_expiry when 'insurance' then w.insurance_expiry else w.nrcpd_expiry end;
    if e < current_date or e < held then raise exception 'That date has passed, or is earlier than the one we hold. Add an older copy as Other.'; end if;
    insert into compliance_documents (person_id, kind, number, expiry, file_path, file_name)
    values (pid, k, nullif(btrim(p->>'number'), ''), e, path, nm) returning id into fid;
    perform decide_compliance_document(fid, true, 'Added by staff');
  elsif k in ('cv', 'photo', 'qualification', 'agreement', 'id', 'other') then
    insert into worker_files (person_id, kind, file_path, file_name, added_by) values (pid, k, path, nm, (private.me()).id) returning id into fid;
  else raise exception 'Choose what the file is'; end if;
  return fid;
end $$;
revoke all on function public.staff_add_worker_file(jsonb) from public, anon;
grant execute on function public.staff_add_worker_file(jsonb) to authenticated;
notify pgrst, 'reload schema';
