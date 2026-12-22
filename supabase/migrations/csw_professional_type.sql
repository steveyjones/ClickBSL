-- CSW as its own professional type (Rich's 2027 brief).
-- A professional (role 'interpreter') now has professions: interpreter, csw or both.
-- Offers, accepted offers and on-demand calls only go to people set up for that type.
-- NRCPD is only required for interpreter work; DBS and insurance apply to both.

alter table public.people
  add column if not exists professions public.support_type[] not null default '{}',
  add column if not exists csw_level text,                          -- e.g. 'BSL Level 3', 'BSL Level 6'
  add column if not exists csw_skills text[] not null default '{}'; -- see CSW_SKILLS in src/shell.html

-- Everyone already set up as a professional is an interpreter.
update public.people set professions = '{interpreter}'
  where 'interpreter' = any(roles) and professions = '{}';

alter table public.calls
  add column if not exists support_type public.support_type not null default 'interpreter';

-- A professional saved without a type counts as an interpreter (keeps CRM and application imports working).
create or replace function private.people_professions_default() returns trigger
language plpgsql set search_path to '' as $$
begin
  if 'interpreter' = any(new.roles) and coalesce(cardinality(new.professions), 0) = 0 then
    new.professions := '{interpreter}';
  end if;
  return new;
end $$;
drop trigger if exists t_people_professions on public.people;
create trigger t_people_professions before insert or update of roles, professions on public.people
  for each row execute function private.people_professions_default();

-- Why this person can't do this kind of work (null = fine).
create or replace function private.profession_block(p_person uuid, p_support public.support_type)
returns text language sql stable security definer set search_path to 'public' as $$
  select case when not (coalesce(p_support, 'interpreter') = any(p.professions))
    then case when coalesce(p_support, 'interpreter') = 'csw' then 'Not set up as a CSW' else 'Not set up as an interpreter' end end
  from people p where p.id = p_person $$;

-- Compliance by type of work: NRCPD only matters for interpreting.
create or replace function private.compliance_block(p_person uuid, p_day date, p_support public.support_type)
returns text language sql stable security definer set search_path to 'public' as $$
  select case
    when coalesce(p_support, 'interpreter') = 'interpreter' and p.nrcpd_expiry is not null and p.nrcpd_expiry < coalesce(p_day, current_date) then 'NRCPD registration expires before this session'
    when p.dbs_expiry is not null and p.dbs_expiry < coalesce(p_day, current_date) then 'DBS check expires before this session'
    when p.insurance_expiry is not null and p.insurance_expiry < coalesce(p_day, current_date) then 'Insurance expires before this session'
  end from people p where p.id = p_person $$;

create or replace function private.compliance_block(p_person uuid, p_day date)
returns text language sql stable security definer set search_path to 'public' as $$
  select private.compliance_block(p_person, p_day, 'interpreter'::public.support_type) $$;

-- Offers can only be sent to someone set up for the booking's type of work.
create or replace function private.offer_profession_check() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare why text;
begin
  select private.profession_block(new.interpreter_id, b.support_type) into why from bookings b where b.id = new.booking_id;
  if why is not null then raise exception '%: this booking needs a %', why,
    (select case when support_type = 'csw' then 'CSW' else 'interpreter' end from bookings where id = new.booking_id); end if;
  return new;
end $$;
drop trigger if exists t_offer_profession_check on public.booking_offers;
create trigger t_offer_profession_check before insert on public.booking_offers
  for each row execute function private.offer_profession_check();

create or replace function public.accept_offer(p_token text)
 returns bookings language plpgsql security definer set search_path to 'public' as $function$
declare o booking_offers; b bookings; why text;
begin
  select * into o from booking_offers where token = p_token for update;
  if not found then raise exception 'offer not found'; end if;
  if o.status <> 'sent' or (o.expires_at is not null and o.expires_at < now()) then raise exception 'offer no longer open'; end if;
  select * into b from bookings where id = o.booking_id for update;
  why := private.profession_block(o.interpreter_id, b.support_type);
  if why is not null then raise exception '% – ask the bookings team to update your profile', why; end if;
  why := private.compliance_block(o.interpreter_id, b.start_date, b.support_type);
  if why is not null then raise exception '% – upload your renewed document in the portal, then ask the bookings team to re-offer', why; end if;
  if b.interpreter_id is not null and b.interpreters_needed = 1 then
    update booking_offers set status = 'expired', responded_at = now() where id = o.id;
    raise exception 'booking already filled';
  end if;
  if b.interpreter_id is null then
    update bookings set interpreter_id = o.interpreter_id, status = case when interpreters_needed = 1 then 'confirmed'::booking_status else status end where id = b.id returning * into b;
  else
    update bookings set coworker_id = o.interpreter_id, status = 'confirmed' where id = b.id returning * into b;
  end if;
  update booking_offers set status = 'accepted', responded_at = now() where id = o.id;
  if b.status = 'confirmed' then
    update booking_offers set status = 'withdrawn' where booking_id = b.id and status = 'sent';
  end if;
  update bookings set interpreter_name = (select concat_ws(' ', first_name, last_name) from people where id = b.interpreter_id),
                      interpreter_email = (select email from people where id = b.interpreter_id),
                      coworker_name = (select concat_ws(' ', first_name, last_name) from people where id = b.coworker_id)
  where id = b.id returning * into b;
  return b;
end $function$;

-- On demand: the client chooses interpreter or CSW; only that type can take the call.
drop function if exists public.request_call(text, text);
create or replace function public.request_call(p_mode text default 'call', p_note text default null, p_support public.support_type default 'interpreter')
 returns uuid language plpgsql security definer set search_path to 'public' as $function$
declare me people; fid uuid; cid uuid;
begin
  select * into me from people where auth_user_id = auth.uid();
  if me.id is null then raise exception 'not signed in'; end if;
  select id into fid from funding_accounts
    where holder_id = me.id and status in ('active','low')
      and ('on_demand' = any(services_allowed))
      and (minutes_remaining is null or minutes_remaining > 0)
      and (end_date is null or end_date >= current_date)
    order by end_date desc nulls last limit 1;
  if fid is null and not private.is_staff() then
    raise exception 'You have no on-demand minutes left. Please top up or contact ClickBSL.';
  end if;
  update calls set status = 'cancelled', ended_at = now() where client_id = me.id and status = 'waiting';
  insert into calls (client_id, client_name, funding_id, mode, note, status, queued_at, support_type)
  values (me.id, trim(coalesce(me.first_name,'') || ' ' || coalesce(me.last_name,'')), fid, coalesce(p_mode,'call'), p_note, 'waiting', now(), coalesce(p_support, 'interpreter'))
  returning id into cid;
  return cid;
end $function$;
revoke all on function public.request_call(text, text, public.support_type) from public, anon;
grant execute on function public.request_call(text, text, public.support_type) to authenticated;

create or replace function public.accept_call(p_call uuid)
 returns uuid language plpgsql security definer set search_path to 'public' as $function$
declare me people; c calls; got uuid;
begin
  select * into me from people where auth_user_id = auth.uid();
  if me.id is null or not ('interpreter' = any(me.roles)) then raise exception 'interpreters and CSWs only'; end if;
  select * into c from calls where id = p_call;
  if found and not (c.support_type = any(me.professions)) then
    raise exception 'This caller asked for %, and you are not set up for that', case when c.support_type = 'csw' then 'a CSW' else 'an interpreter' end;
  end if;
  update calls set interpreter_id = me.id, status = 'active', started_at = now()
    where id = p_call and status = 'waiting' returning id into got;
  if got is null then raise exception 'Someone else has already taken this call.'; end if;
  update people set last_seen = now() where id = me.id;
  return got;
end $function$;

-- Only staff can change someone's professional type, CSW level or skills.
create or replace function private.people_guard() returns trigger
 language plpgsql set search_path to 'public' as $function$
begin
  if coalesce(current_setting('app.bypass_people_guard', true), '') = 'on' then return new; end if;
  if auth.role() is distinct from 'authenticated' then return new; end if;
  if not private.is_staff() and
     (new.roles is distinct from old.roles or new.auth_user_id is distinct from old.auth_user_id or new.email is distinct from old.email
      or new.ghl_contact_id is distinct from old.ghl_contact_id or new.organisation_id is distinct from old.organisation_id or new.org_admin is distinct from old.org_admin
      or new.nrcpd_number is distinct from old.nrcpd_number or new.nrcpd_expiry is distinct from old.nrcpd_expiry
      or new.dbs_expiry is distinct from old.dbs_expiry or new.insurance_expiry is distinct from old.insurance_expiry
      or new.hourly_rate is distinct from old.hourly_rate or new.vat_number is distinct from old.vat_number
      or new.self_bill_agreed_at is distinct from old.self_bill_agreed_at
      or new.professions is distinct from old.professions or new.csw_level is distinct from old.csw_level or new.csw_skills is distinct from old.csw_skills) then
    raise exception 'not allowed';
  end if;
  if not private.is_finance() and (new.rate_card_id is distinct from old.rate_card_id or new.pay_card_id is distinct from old.pay_card_id
      or new.pay_overrides is distinct from old.pay_overrides or new.employment is distinct from old.employment) then
    raise exception 'Only finance can change rate cards and pay profiles';
  end if;
  return new;
end $function$;

-- (applied as csw_compliance_by_type) document checks use the booking's type of work
--   my_offer_pay:  blocked := coalesce(private.profession_block(me, o.support_type), private.compliance_block(me, o.start_date, o.support_type));
--   health_check:  private.compliance_block(pp.id, b.start_date, b.support_type)
-- (applied as csw_crm_push_on_type_change) private.people_to_crm also pushes when professions change,
--   so crm-people-sync can set the CRM tags clickbsl-interpreter / clickbsl-csw.
