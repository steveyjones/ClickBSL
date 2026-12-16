-- Proposals → bookings.
-- Staff build a proposal on the Bookings page: the client plus one or more sessions, using the same fields as
-- "+ New booking". Nothing is booked yet, so nothing reaches interpreters. The proposal document is sent from the CRM
-- (Documents & Contracts). The edge function crm-proposals (cron every 5 min) links each open proposal to its CRM
-- document and, once the client has signed or accepted it, creates the bookings through public.staff_create_booking,
-- acting as the staff member who made the proposal. Staff can also mark a proposal accepted by hand (e.g. accepted by
-- email or phone). If a booking can't be made (date passed, funding check), the proposal shows the reason and staff
-- fix it and press Retry.

create table if not exists public.proposals (
  id uuid primary key default gen_random_uuid(),
  reference text not null unique,
  status text not null default 'draft' check (status in ('draft', 'sent', 'booked', 'failed', 'cancelled', 'expired')),
  client_id uuid references public.people(id),
  client_name text,
  client_email text,
  crm_contact_id text,
  sessions jsonb not null default '[]'::jsonb,   -- each item is a staff_create_booking payload
  estimate numeric,
  valid_until date,
  notes text,
  crm_document_ref text,                         -- what staff pasted: the CRM document id or its signing link
  crm_document_id text,
  crm_document_name text,
  crm_status text,
  crm_checked_at timestamptz,
  accepted_at timestamptz,
  accepted_via text check (accepted_via in ('crm', 'staff')),
  accepted_by uuid references public.people(id),
  booking_ids uuid[] not null default '{}',
  error text,
  created_by uuid references public.people(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists proposals_open on public.proposals (status) where status in ('draft', 'sent', 'failed');

alter table public.proposals enable row level security;
drop policy if exists proposals_staff_read on public.proposals;
create policy proposals_staff_read on public.proposals for select to authenticated using (private.is_staff());
-- all writes go through the functions below
revoke insert, update, delete on public.proposals from anon, authenticated;

-- one session, checked the way staff_create_booking checks it, so problems show when the proposal is made
create or replace function private.proposal_check_session(s jsonb) returns void
language plpgsql stable set search_path to 'public' as $$
declare svc service;
begin
  svc := nullif(s->>'service', '')::service;
  if svc is null or svc not in ('onsite', 'remote') then raise exception 'Choose in person or remote'; end if;
  if nullif(s->>'start_date', '') is null or coalesce(s->>'start_time', '') !~ '^\d{1,2}:\d{2}$' then raise exception 'Date and start time are needed'; end if;
  if ((s->>'start_date') || ' ' || (s->>'start_time'))::timestamp < (now() at time zone 'Europe/London') then raise exception 'The session needs to be in the future'; end if;
  if svc = 'onsite' and coalesce(btrim(s->>'postcode'), '') = '' and coalesce(btrim(s->>'address'), '') = '' then raise exception 'Add the address for an in-person session'; end if;
end $$;

-- Save a session into a proposal (a new one, or an open one for the same client).
-- p = the "+ New booking" payload, plus proposal_id (optional), valid_until, proposal_notes.
create or replace function public.staff_save_proposal(p jsonb) returns jsonb
language plpgsql security definer set search_path to 'public' as $$
declare me people; c people; pr proposals; s jsonb; em text; est numeric;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can make proposals'; end if;
  select * into me from people where auth_user_id = auth.uid();
  perform private.proposal_check_session(p);
  -- the session as staff_create_booking will receive it (no direct assignment: interpreters are offered after acceptance)
  s := p - 'proposal_id' - 'valid_until' - 'proposal_notes' - 'interpreter_id' - 'assign_note';

  if nullif(p->>'client_id', '') is not null then
    select * into c from people where id = (p->>'client_id')::uuid;
    if c.id is null then raise exception 'Client not found'; end if;
  else
    if coalesce(btrim(p->>'first_name'), '') = '' then raise exception 'Choose a client, or enter the new customer''s name'; end if;
    em := lower(nullif(btrim(p->>'email'), ''));
    if em is null then raise exception 'Add the new customer''s email: the CRM proposal is matched to them by email'; end if;
    select * into c from people where lower(email) = em limit 1;
    if c.id is not null then s := s || jsonb_build_object('client_id', c.id); end if;
  end if;

  if nullif(p->>'proposal_id', '') is not null then
    select * into pr from proposals where id = (p->>'proposal_id')::uuid for update;
    if pr.id is null then raise exception 'Proposal not found'; end if;
    if pr.status not in ('draft', 'sent', 'failed') then raise exception 'Proposal % is %: start a new one', pr.reference, pr.status; end if;
    if coalesce(c.id::text, em) is distinct from coalesce(pr.client_id::text, pr.client_email) then raise exception 'That proposal is for a different client'; end if;
    update proposals set sessions = sessions || jsonb_build_array(s),
      valid_until = coalesce(nullif(p->>'valid_until', '')::date, valid_until),
      notes = coalesce(nullif(btrim(p->>'proposal_notes'), ''), notes), updated_at = now()
    where id = pr.id returning * into pr;
  else
    insert into proposals (reference, client_id, client_name, client_email, crm_contact_id, sessions, valid_until, notes, created_by)
    values ('PQ-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 6)), c.id,
      coalesce(nullif(trim(concat_ws(' ', c.first_name, c.last_name)), ''), nullif(trim(concat_ws(' ', btrim(p->>'first_name'), btrim(p->>'last_name'))), '')),
      coalesce(lower(c.email), em), c.ghl_contact_id, jsonb_build_array(s),
      coalesce(nullif(p->>'valid_until', '')::date, (now() at time zone 'Europe/London')::date + 14),
      nullif(btrim(p->>'proposal_notes'), ''), me.id)
    returning * into pr;
  end if;
  return to_jsonb(pr);
end $$;

-- Turn an accepted proposal into bookings. All sessions are booked or none are.
-- Runs staff_create_booking as the staff member who made the proposal (or the one who marked it accepted).
create or replace function private.proposal_book(p_id uuid, p_via text, p_by uuid default null) returns proposals
language plpgsql security definer set search_path to 'public' as $$
declare pr proposals; actor people; s jsonb; r jsonb; ids uuid[] := '{}'; old_claims text; i int := 0; n int;
begin
  select * into pr from proposals where id = p_id for update;
  if pr.id is null then raise exception 'Proposal not found'; end if;
  if pr.status = 'booked' then return pr; end if;
  if pr.status in ('cancelled', 'expired') then raise exception 'Proposal % is %', pr.reference, pr.status; end if;
  n := jsonb_array_length(pr.sessions);
  if n = 0 then raise exception 'Proposal % has no sessions', pr.reference; end if;

  select * into actor from people where id = coalesce(p_by, pr.created_by);
  if actor.auth_user_id is null or not (actor.roles && '{ops,finance,admin}') then
    select * into actor from people where id = pr.created_by;
  end if;
  if actor.auth_user_id is null or not (actor.roles && '{ops,finance,admin}') then
    raise exception 'The person who made this proposal is no longer on the bookings team: open it and press Retry';
  end if;

  old_claims := current_setting('request.jwt.claims', true);
  begin
    perform set_config('request.jwt.claims', jsonb_build_object('sub', actor.auth_user_id, 'role', 'authenticated', 'aal', 'aal2')::text, true);
    for s in select value from jsonb_array_elements(pr.sessions) loop
      i := i + 1;
      begin
        r := public.staff_create_booking(s || jsonb_build_object(
          'first_name', coalesce(s->>'first_name', split_part(pr.client_name, ' ', 1)),
          'email', coalesce(s->>'email', pr.client_email),
          'notes', concat_ws(E'\n', nullif(s->>'notes', ''), 'From proposal ' || pr.reference || ' (accepted ' || case p_via when 'crm' then 'in the CRM' else 'by ' || coalesce(actor.first_name, 'staff') end || ')')));
      exception when others then
        raise exception 'Session % of % (% %): %', i, n, s->>'start_date', s->>'start_time', sqlerrm;
      end;
      ids := ids || (r->>'id')::uuid;
      -- the next sessions book against the same person (staff_create_booking matched or created them)
      if pr.client_id is null and r->>'client_id' is not null then
        update proposals set client_id = (r->>'client_id')::uuid where id = pr.id returning * into pr;
      end if;
    end loop;
    perform set_config('request.jwt.claims', coalesce(old_claims, ''), true);
    update proposals set status = 'booked', booking_ids = ids, error = null,
      accepted_at = coalesce(accepted_at, now()), accepted_via = coalesce(accepted_via, p_via),
      accepted_by = coalesce(accepted_by, case when p_via = 'staff' then p_by end), updated_at = now()
    where id = pr.id returning * into pr;
  exception when others then
    perform set_config('request.jwt.claims', coalesce(old_claims, ''), true);
    update proposals set status = 'failed', error = sqlerrm,
      accepted_at = coalesce(accepted_at, now()), accepted_via = coalesce(accepted_via, p_via),
      accepted_by = coalesce(accepted_by, case when p_via = 'staff' then p_by end), updated_at = now()
    where id = p_id returning * into pr;
  end;
  return pr;
end $$;

-- Staff actions on a proposal: link (p_value = CRM document id or signing link), accept, retry, cancel,
-- remove (p_value = session number from 1), unlink.
create or replace function public.staff_proposal_action(p_id uuid, p_action text, p_value text default null) returns jsonb
language plpgsql security definer set search_path to 'public' as $$
declare me people; pr proposals; v text := nullif(btrim(p_value), '');
begin
  if not private.is_staff() then raise exception 'Only the bookings team can change proposals'; end if;
  select * into me from people where auth_user_id = auth.uid();
  select * into pr from proposals where id = p_id for update;
  if pr.id is null then raise exception 'Proposal not found'; end if;
  if p_action = 'link' then
    if pr.status not in ('draft', 'sent', 'failed') then raise exception 'Proposal is %', pr.status; end if;
    if v is null then raise exception 'Paste the CRM document link or id'; end if;
    -- keep the last path part of a link (…/documents/v1/<id>), or the id itself
    v := regexp_replace(split_part(split_part(v, '?', 1), '#', 1), '^.*/', '');
    update proposals set crm_document_ref = v, crm_document_id = null, crm_status = null,
      status = case when status = 'draft' then 'sent' else status end, updated_at = now() where id = pr.id returning * into pr;
  elsif p_action = 'unlink' then
    update proposals set crm_document_ref = null, crm_document_id = null, crm_document_name = null, crm_status = null,
      status = case when status = 'sent' then 'draft' else status end, updated_at = now() where id = pr.id returning * into pr;
  elsif p_action in ('accept', 'retry') then
    if pr.status not in ('draft', 'sent', 'failed') then raise exception 'Proposal is %', pr.status; end if;
    pr := private.proposal_book(pr.id, 'staff', me.id);
  elsif p_action = 'cancel' then
    if pr.status = 'booked' then raise exception 'Already booked: cancel the bookings instead'; end if;
    update proposals set status = 'cancelled', updated_at = now() where id = pr.id returning * into pr;
  elsif p_action = 'remove' then
    if pr.status not in ('draft', 'sent', 'failed') then raise exception 'Proposal is %', pr.status; end if;
    if jsonb_array_length(pr.sessions) <= 1 then raise exception 'That is the only session: cancel the proposal instead'; end if;
    update proposals set sessions = sessions - (v::int - 1), updated_at = now() where id = pr.id returning * into pr;
  else
    raise exception 'Unknown action %', p_action;
  end if;
  return to_jsonb(pr);
end $$;

-- Called by the crm-proposals edge function (service role) with what it found in the CRM.
-- p = {id, crm_document_id, crm_document_name, crm_status, accepted: bool, expired: bool, crm_contact_id}
create or replace function public.proposal_crm_update(p jsonb) returns jsonb
language plpgsql security definer set search_path to 'public' as $$
declare pr proposals;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'Not allowed'; end if;
  update proposals set
    crm_document_id = coalesce(nullif(p->>'crm_document_id', ''), crm_document_id),
    crm_document_name = coalesce(nullif(p->>'crm_document_name', ''), crm_document_name),
    crm_status = coalesce(nullif(p->>'crm_status', ''), crm_status),
    crm_contact_id = coalesce(crm_contact_id, nullif(p->>'crm_contact_id', '')),
    status = case when status = 'draft' and nullif(p->>'crm_document_id', '') is not null then 'sent' else status end,
    crm_checked_at = now(), updated_at = now()
  where id = (p->>'id')::uuid and status in ('draft', 'sent') returning * into pr;
  if pr.id is null then return null; end if;
  if coalesce((p->>'accepted')::boolean, false) then
    pr := private.proposal_book(pr.id, 'crm', null);
  elsif coalesce((p->>'expired')::boolean, false) then
    update proposals set status = 'expired', updated_at = now() where id = pr.id returning * into pr;
  end if;
  return to_jsonb(pr);
end $$;

revoke all on function public.staff_save_proposal(jsonb) from public, anon;
revoke all on function public.staff_proposal_action(uuid, text, text) from public, anon;
revoke all on function public.proposal_crm_update(jsonb) from public, anon, authenticated;
revoke all on function private.proposal_book(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.staff_save_proposal(jsonb) to authenticated;
grant execute on function public.staff_proposal_action(uuid, text, text) to authenticated;
grant execute on function public.proposal_crm_update(jsonb) to service_role;
grant select on public.proposals to authenticated;

-- check the CRM every 5 minutes, only while proposals are waiting
select cron.unschedule('crm-proposals') where exists (select 1 from cron.job where jobname = 'crm-proposals');
select cron.schedule('crm-proposals', '*/5 * * * *',
  $$ select private.call_fn('crm-proposals', '{}'::jsonb) where exists (select 1 from public.proposals where status in ('draft', 'sent')) $$);
