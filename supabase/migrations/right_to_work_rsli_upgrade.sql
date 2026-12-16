-- Right to work and the TSLI -> RSLI upgrade (Steve, 16 Dec 2026)
--   * Every interpreter, CSW and note-taker has their right to work checked. Staff record each check
--     (date, document, who checked, expiry if the permission is time-limited) with a copy of the document.
--   * Time-limited right to work gets the same reminders as NRCPD, DBS and insurance, and an expired one blocks offers.
--   * Interpreters can upload a renewed right-to-work document, and a TSLI can upload a new NRCPD badge
--     to say they're now an RSLI. Both go to Documents to check; accepting does the update and keeps the record.

alter table public.people
  add column if not exists rtw_checked_on date,   -- latest right-to-work check (null = not checked yet)
  add column if not exists rtw_expiry date;       -- null = no time limit (or not checked yet)

create table if not exists public.right_to_work_checks (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references public.people(id) on delete cascade,
  checked_on date not null,
  doc_type text not null check (doc_type in ('uk_passport', 'irish_passport', 'share_code', 'birth_certificate', 'other')),
  share_code text,
  expiry date,                                    -- null = no time limit
  file_path text,                                 -- private 'compliance' bucket
  file_name text,
  note text,
  checked_by uuid references public.people(id),
  document_id uuid references public.compliance_documents(id),
  created_at timestamptz not null default now()
);
create index if not exists right_to_work_checks_person on public.right_to_work_checks(person_id, checked_on desc);
alter table public.right_to_work_checks enable row level security;
drop policy if exists rtw_read on public.right_to_work_checks;
create policy rtw_read on public.right_to_work_checks for select using (person_id = (private.me()).id or private.is_staff());
-- written only through record_right_to_work / decide_compliance_document

alter table public.compliance_documents drop constraint if exists compliance_documents_kind_check;
alter table public.compliance_documents add constraint compliance_documents_kind_check check (kind in ('nrcpd', 'dbs', 'insurance', 'rtw', 'rsli'));

-- Staff record a right-to-work check. The file is uploaded first to the 'compliance' bucket.
create or replace function public.record_right_to_work(p jsonb)
returns uuid language plpgsql security definer set search_path to 'public' as $$
declare pid uuid := nullif(p->>'person_id', '')::uuid; d date := coalesce(nullif(p->>'checked_on', '')::date, current_date);
        e date := nullif(p->>'expiry', '')::date; t text := p->>'doc_type'; path text := nullif(p->>'file_path', ''); cid uuid;
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  if not exists (select 1 from people where id = pid and 'interpreter' = any(roles)) then raise exception 'Choose an interpreter, CSW or note-taker'; end if;
  if t is null or t not in ('uk_passport', 'irish_passport', 'share_code', 'birth_certificate', 'other') then raise exception 'Choose the document you checked'; end if;
  if d > current_date then raise exception 'The check date can''t be in the future'; end if;
  if e is not null and e <= d then raise exception 'The expiry date must be after the check date'; end if;
  if t = 'share_code' and coalesce(btrim(p->>'share_code'), '') = '' then raise exception 'Add the share code you checked'; end if;
  if t = 'share_code' and e is null then raise exception 'Add the date their permission ends (from the Home Office check)'; end if;
  if path is null then raise exception 'Upload a copy of the document or the online check'; end if;
  if not exists (select 1 from storage.objects where bucket_id = 'compliance' and name = path) then raise exception 'File not found'; end if;
  insert into right_to_work_checks(person_id, checked_on, doc_type, share_code, expiry, file_path, file_name, note, checked_by)
  values (pid, d, t, nullif(upper(btrim(p->>'share_code')), ''), e, path, left(p->>'file_name', 200), nullif(btrim(p->>'note'), ''), (private.me()).id)
  returning id into cid;
  update people set rtw_checked_on = d, rtw_expiry = e where id = pid and (rtw_checked_on is null or rtw_checked_on <= d);
  return cid;
end $$;
revoke all on function public.record_right_to_work(jsonb) from public, anon;
grant execute on function public.record_right_to_work(jsonb) to authenticated;

-- Interpreters upload: renewed NRCPD, DBS, insurance or right to work, or (a TSLI) the NRCPD badge that shows they're now an RSLI.
create or replace function public.submit_compliance_document(p jsonb)
returns uuid language plpgsql security definer set search_path to 'public' as $function$
declare me uuid := (private.me()).id; r record; did uuid; k text := p->>'kind'; e date := nullif(p->>'expiry','')::date; path text := p->>'file_path';
begin
  select id, roles, interpreter_level into r from people where id = me;
  if r.id is null or not ('interpreter' = any(r.roles)) then raise exception 'Only interpreters can upload documents'; end if;
  if k is null or k not in ('nrcpd','dbs','insurance','rtw','rsli') then raise exception 'Unknown document type'; end if;
  if k = 'rsli' and r.interpreter_level is distinct from 'TSLI' then raise exception 'Only a trainee interpreter (TSLI) can send this'; end if;
  if k = 'rsli' and exists (select 1 from compliance_documents where person_id = me and kind = 'rsli' and status = 'pending') then raise exception 'Your RSLI badge is already waiting to be checked'; end if;
  if e is null then raise exception 'Add the expiry date'; end if;
  if e < current_date then raise exception 'That expiry date has already passed'; end if;
  if path is null or split_part(path, '/', 1) <> auth.uid()::text then raise exception 'Upload the file first'; end if;
  if not exists (select 1 from storage.objects where bucket_id = 'compliance' and name = path) then raise exception 'File not found'; end if;
  insert into compliance_documents(person_id, kind, number, expiry, file_path, file_name)
  values (me, k, nullif(trim(p->>'number'), ''), e, path, left(p->>'file_name', 200)) returning id into did;
  perform private.call_fn('crm-people-sync', jsonb_build_object('document_id', did));
  return did;
end $function$;

-- Staff accept or send back. Accepting an 'rsli' badge makes them an RSLI (and updates NRCPD);
-- accepting 'rtw' records a right-to-work check. The document row keeps who decided and when.
create or replace function public.decide_compliance_document(p_doc uuid, p_accept boolean, p_note text default null)
returns text language plpgsql security definer set search_path to 'public' as $function$
declare d compliance_documents;
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  select * into d from compliance_documents where id = p_doc for update;
  if d.id is null then raise exception 'Document not found'; end if;
  if d.status <> 'pending' then raise exception 'Already %', d.status; end if;
  update compliance_documents set status = case when p_accept then 'accepted' else 'rejected' end, note = nullif(trim(p_note), ''),
    decided_at = now(), decided_by = (private.me()).id where id = p_doc;
  if p_accept then
    update people set
      nrcpd_expiry = case when d.kind in ('nrcpd', 'rsli') then d.expiry else nrcpd_expiry end,
      nrcpd_number = case when d.kind in ('nrcpd', 'rsli') then coalesce(d.number, nrcpd_number) else nrcpd_number end,
      dbs_expiry = case when d.kind = 'dbs' then d.expiry else dbs_expiry end,
      insurance_expiry = case when d.kind = 'insurance' then d.expiry else insurance_expiry end,
      interpreter_level = case when d.kind = 'rsli' then 'RSLI' else interpreter_level end,
      rtw_checked_on = case when d.kind = 'rtw' then current_date else rtw_checked_on end,
      rtw_expiry = case when d.kind = 'rtw' then d.expiry else rtw_expiry end
    where id = d.person_id;
    if d.kind = 'rtw' then
      insert into right_to_work_checks(person_id, checked_on, doc_type, expiry, file_path, file_name, note, checked_by, document_id)
      values (d.person_id, current_date, 'other', d.expiry, d.file_path, d.file_name,
              coalesce(nullif(trim(p_note), ''), 'Renewed document uploaded by them and accepted in Documents to check'), (private.me()).id, d.id);
    end if;
  end if;
  return case when p_accept then 'accepted' else 'rejected' end;
end $function$;

create or replace function pg_temp.patch(sig text, a text, b text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(sig::regprocedure); n int;
begin
  n := (length(d) - length(replace(d, a, ''))) / length(a);
  if n <> 1 then raise exception 'patch % expected 1 match, found %: %', sig, n, a; end if;
  execute replace(d, a, b);
end $$;

-- only staff change right-to-work dates
select pg_temp.patch('private.people_guard()',
  'or new.interpreter_level is distinct from old.interpreter_level)',
  'or new.interpreter_level is distinct from old.interpreter_level or new.rtw_checked_on is distinct from old.rtw_checked_on or new.rtw_expiry is distinct from old.rtw_expiry)');

-- an expired right to work blocks offers and assigning, like DBS and insurance
select pg_temp.patch('private.compliance_block(uuid, date, support_type)',
  '    when p.insurance_expiry is not null',
  '    when p.rtw_expiry is not null and p.rtw_expiry < coalesce(p_day, current_date) then ''Right to work expires before this session''
    when p.insurance_expiry is not null');

-- reminders before a time-limited right to work ends
select pg_temp.patch('private.plan_document_reminders()',
  '(''insurance'', p.insurance_expiry)) x(doc, expiry)',
  '(''insurance'', p.insurance_expiry), (''rtw'', p.rtw_expiry)) x(doc, expiry)');
select pg_temp.patch('private.plan_document_reminders()',
  'when ''dbs'' then p.dbs_expiry else p.insurance_expiry end',
  'when ''dbs'' then p.dbs_expiry when ''rtw'' then p.rtw_expiry else p.insurance_expiry end');
