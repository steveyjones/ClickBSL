-- Fixes from the 18 Dec 2026 end-to-end test (report: "ClickBSL end-to-end test report").
-- Numbers match the report. Safe to re-run. Test: tests/e2e_fixes.sql (rolls itself back).

-- helper: an admin who has passed the staff sign-in checks
create or replace function private.is_admin() returns boolean
language sql stable security definer set search_path to 'public' as $$
  select coalesce((select 'admin' = any(roles) from people where auth_user_id = auth.uid()), false) and private.staff_mfa_ok()
$$;
revoke all on function private.is_admin() from public, anon;
grant execute on function private.is_admin() to authenticated;

-- 1. Clients could insert a booking row directly (e.g. already "confirmed", with an interpreter and no price).
--    Every client/organisation booking goes through create_booking / org_create_booking / signup-intake, so only staff insert directly.
drop policy if exists bookings_insert on public.bookings;
create policy bookings_insert on public.bookings for insert to authenticated with check (private.is_staff());

-- 2. Ops could give themselves finance/admin, or take over a staff account by changing its email or sign-in link.
--    Non-admin staff may only add/remove the client, booker and interpreter roles, and can't change who signs in to a staff account.
create or replace function private.people_guard()
 returns trigger language plpgsql set search_path to 'public' as $function$
declare priv constant person_role[] := '{ops,finance,admin}';
begin
  if coalesce(current_setting('app.bypass_people_guard', true), '') = 'on' then return new; end if;
  if auth.role() is distinct from 'authenticated' then return new; end if;
  if tg_op = 'INSERT' then
    if not private.is_admin() and coalesce(new.roles, '{}') && priv then raise exception 'Only an admin can add staff (ops, finance or admin)'; end if;
    if not private.is_admin() and coalesce(new.org_admin, false) then raise exception 'not allowed'; end if;
    return new;
  end if;
  if not private.is_staff() and
     (new.roles is distinct from old.roles or new.auth_user_id is distinct from old.auth_user_id or new.email is distinct from old.email
      or new.ghl_contact_id is distinct from old.ghl_contact_id or new.organisation_id is distinct from old.organisation_id or new.org_admin is distinct from old.org_admin
      or new.nrcpd_number is distinct from old.nrcpd_number or new.nrcpd_expiry is distinct from old.nrcpd_expiry
      or new.dbs_expiry is distinct from old.dbs_expiry or new.insurance_expiry is distinct from old.insurance_expiry
      or new.hourly_rate is distinct from old.hourly_rate or new.vat_number is distinct from old.vat_number
      or new.self_bill_agreed_at is distinct from old.self_bill_agreed_at
      or new.professions is distinct from old.professions or new.csw_level is distinct from old.csw_level or new.csw_skills is distinct from old.csw_skills or new.interpreter_level is distinct from old.interpreter_level or new.rtw_checked_on is distinct from old.rtw_checked_on or new.rtw_expiry is distinct from old.rtw_expiry) then
    raise exception 'not allowed';
  end if;
  if private.is_staff() and not private.is_admin() then
    -- staff roles (ops, finance, admin) can only be given or taken away by an admin
    if array(select unnest(coalesce(new.roles, '{}')) intersect select unnest(priv) order by 1)
       is distinct from array(select unnest(coalesce(old.roles, '{}')) intersect select unnest(priv) order by 1) then
      raise exception 'Only an admin can change staff roles (ops, finance or admin)';
    end if;
    -- nobody but an admin can move a staff member's sign-in or email
    if coalesce(old.roles, '{}') && priv and (new.auth_user_id is distinct from old.auth_user_id or new.email is distinct from old.email) then
      raise exception 'Only an admin can change a staff member''s email or sign-in';
    end if;
  end if;
  if not private.is_finance() and (new.rate_card_id is distinct from old.rate_card_id or new.pay_card_id is distinct from old.pay_card_id
      or new.pay_overrides is distinct from old.pay_overrides or new.employment is distinct from old.employment) then
    raise exception 'Only finance can change rate cards and pay profiles';
  end if;
  return new;
end $function$;
drop trigger if exists t_people_guard_ins on public.people;
create trigger t_people_guard_ins before insert on public.people for each row execute function private.people_guard();

-- 2 (cont). Ops could turn off staff two-step sign-in, switch messages to live, or remove someone's dashboard block.
create or replace function private.app_settings_guard()
 returns trigger language plpgsql security definer set search_path to '' as $function$
begin
  if auth.role() = 'authenticated' and coalesce(new.key, old.key) in ('finance', 'rate_card', 'products', 'directors', 'funding_rules', 'bank_holidays') and not private.is_finance() then
    raise exception 'Only finance can change prices and finance settings';
  end if;
  if auth.role() = 'authenticated' and coalesce(new.key, old.key) in ('security', 'portal_blocks', 'applications', 'portal_urls') and not private.is_admin() then
    raise exception 'Only an admin can change this setting';
  end if;
  if auth.role() = 'authenticated' and coalesce(new.key, old.key) = 'messages' and not private.is_admin()
     and (tg_op <> 'UPDATE' or new.value->'mode' is distinct from old.value->'mode' or new.value->'test_recipients' is distinct from old.value->'test_recipients') then
    raise exception 'Only an admin can switch messages between off, test and live, or change who gets test messages';
  end if;
  if tg_op in ('UPDATE', 'INSERT') and coalesce(new.key, '') in ('finance', 'rate_card', 'products', 'kpi_targets', 'directors', 'funding_rules', 'bank_holidays', 'security', 'portal_blocks', 'messages') then
    insert into public.settings_history(key, old_value, new_value, changed_by)
    values (new.key, case when tg_op = 'UPDATE' then old.value end, new.value, (select id from public.people where auth_user_id = auth.uid()));
  end if;
  return coalesce(new, old);
end $function$;

-- 5. An organisation admin could pull any existing client (with their own account and bookings) into their organisation.
create or replace function public.org_add_member(p_first text, p_last text, p_email text, p_phone text, p_is_booker boolean default false)
 returns uuid language plpgsql security definer set search_path to 'public' as $function$
declare me people; ex people; pid uuid; e text := lower(trim(coalesce(p_email,'')));
begin
  select * into me from people where auth_user_id = auth.uid();
  if me.id is null or me.organisation_id is null or not me.org_admin then raise exception 'not an organisation account'; end if;
  if coalesce(trim(p_first),'') = '' then raise exception 'first name is required'; end if;
  perform set_config('app.bypass_people_guard','on',true);
  if e <> '' then select * into ex from people where lower(email) = e; end if;
  if ex.id is not null then
    if ex.organisation_id is distinct from me.organisation_id then
      if ex.organisation_id is not null then raise exception 'that person belongs to another organisation'; end if;
      -- someone who already uses ClickBSL on their own is never moved silently: the bookings team links them after checking with them
      if ex.auth_user_id is not null or ex.roles && '{interpreter,ops,finance,admin}'::person_role[]
         or exists (select 1 from bookings where client_id = ex.id) then
        raise exception 'That email already has its own ClickBSL account. Please ask the bookings team to add them to your organisation.';
      end if;
    end if;
    update people set organisation_id = me.organisation_id,
      roles = case when p_is_booker then array(select distinct unnest(roles || '{booker}'::person_role[])) else array(select distinct unnest(roles || '{client}'::person_role[])) end,
      org_admin = org_admin or p_is_booker
    where id = ex.id;
    pid := ex.id;
  else
    insert into people (first_name, last_name, email, phone, roles, organisation_id, organisation, org_admin)
    values (trim(p_first), trim(p_last), nullif(e,''), nullif(trim(p_phone),''),
      case when p_is_booker then '{booker}'::person_role[] else '{client}'::person_role[] end,
      me.organisation_id, (select name from organisations where id = me.organisation_id), coalesce(p_is_booker,false))
    returning id into pid;
  end if;
  return pid;
end $function$;

-- 7. Staff dashboards read booking messages and right to work checks, but the tables had no SELECT grant (RLS still limits rows).
grant select on public.messages to authenticated;
grant select on public.right_to_work_checks to authenticated;

-- 14. Everyone signed in could read every setting (rate card, directors, finance emails...). Non-staff now read only what their pages use.
drop policy if exists app_settings_read on public.app_settings;
create policy app_settings_read on public.app_settings for select to authenticated
  using (private.is_staff() or key in ('support', 'portal_blocks', 'tsli_restricted', 'series', 'bank_holidays'));

-- 15. An interpreter with an open offer could read the whole booking (client email, phone, invoice email, PO...).
--     Offers are now read through my_offers(), which returns only what's needed to decide. Once accepted they see the booking as before.
drop policy if exists bookings_read on public.bookings;
create policy bookings_read on public.bookings for select to authenticated using (
  private.is_staff() or client_id = (private.me()).id or booker_id = (private.me()).id
  or interpreter_id = (private.me()).id or coworker_id = (private.me()).id);

create or replace function public.my_offers(p_person uuid default null)
 returns jsonb language plpgsql stable security definer set search_path to 'public' as $function$
declare pid uuid := coalesce(p_person, (private.me()).id);
begin
  if pid is distinct from (private.me()).id and not private.is_staff() then raise exception 'not allowed'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'booking_id', o.booking_id, 'interpreter_id', o.interpreter_id, 'status', o.status,
      'expires_at', o.expires_at, 'sent_at', o.sent_at, 'score', o.score, 'reasons', o.reasons,
      'booking', jsonb_build_object('id', b.id, 'reference', b.reference, 'status', b.status, 'service', b.service, 'support_type', b.support_type,
        'appointment_type', b.appointment_type, 'booking_purpose', b.booking_purpose, 'summary', b.summary,
        'starts_at', b.starts_at, 'start_date', b.start_date, 'start_time', b.start_time, 'duration_minutes', b.duration_minutes,
        'address', b.address, 'town', b.town, 'postcode', b.postcode, 'ask_for', b.ask_for, 'platform', b.platform,
        'client_name', b.client_name, 'deaf_person_name', b.deaf_person_name, 'interpreters_needed', b.interpreters_needed,
        'interpreter_id', b.interpreter_id, 'coworker_id', b.coworker_id, 'interpreter_preference', b.interpreter_preference,
        'notes', b.notes, 'series_id', b.series_id, 'series_index', b.series_index, 'repeats', b.repeats)) order by b.starts_at)
    from booking_offers o join bookings b on b.id = o.booking_id
    where o.interpreter_id = pid and o.status = 'sent' and b.status not in ('cancelled')), '[]'::jsonb);
end $function$;
revoke all on function public.my_offers(uuid) from public, anon;
grant execute on function public.my_offers(uuid) to authenticated;

-- 3. A timesheet could be sent for a session that hadn't happened yet.
create or replace function public.submit_timesheet_v2(p jsonb)
 returns uuid language plpgsql security definer set search_path to 'public' as $function$
declare me people; b bookings; tid uuid; st time; en time; brk int; worked int; e jsonb;
begin
  select * into me from people where auth_user_id = auth.uid();
  select * into b from bookings where id = (p->>'booking_id')::uuid;
  if me.id is null or b.id is null or (b.interpreter_id is distinct from me.id and b.coworker_id is distinct from me.id) then raise exception 'booking not found'; end if;
  if b.status not in ('confirmed','in_progress','timesheet_in') then raise exception 'this booking is not open for a timesheet'; end if;
  if b.starts_at is not null and b.starts_at > now() then raise exception 'you can send the timesheet once the session has started'; end if;
  if exists (select 1 from timesheets where booking_id = b.id and interpreter_id = me.id and status <> 'rejected') then raise exception 'you have already sent a timesheet for this booking'; end if;
  brk := coalesce(nullif(p->>'break_minutes','')::int, 0);
  if nullif(p->>'start_time','') is not null and nullif(p->>'end_time','') is not null then
    st := (p->>'start_time')::time; en := (p->>'end_time')::time;
    worked := (extract(epoch from (en - st)) / 60)::int; if worked <= 0 then worked := worked + 1440; end if;
    worked := worked - brk;
  else worked := (p->>'worked_minutes')::int; end if;
  if worked is null or worked <= 0 or worked > 1440 then raise exception 'check the start and finish times'; end if;
  delete from timesheets where booking_id = b.id and interpreter_id = me.id and status = 'rejected';
  insert into timesheets (booking_id, interpreter_id, start_time, end_time, break_minutes, worked_minutes, miles, travel_minutes, notes)
  values (b.id, me.id, nullif(p->>'start_time',''), nullif(p->>'end_time',''), brk, worked,
    coalesce(nullif(p->>'miles','')::numeric, 0), coalesce(nullif(p->>'travel_minutes','')::int, 0), left(nullif(p->>'notes',''), 1000))
  returning id into tid;
  for e in select * from jsonb_array_elements(coalesce(p->'expenses','[]'::jsonb)) loop
    if coalesce((e->>'amount')::numeric, 0) > 0 then
      if nullif(e->>'receipt_path','') is not null and split_part(e->>'receipt_path','/',1) <> auth.uid()::text then raise exception 'bad receipt'; end if;
      insert into timesheet_expenses (timesheet_id, kind, amount, description, receipt_path)
      values (tid, coalesce(nullif(e->>'kind',''),'other'), (e->>'amount')::numeric, left(e->>'description', 200), nullif(e->>'receipt_path',''));
    end if;
  end loop;
  update timesheets set quote = private.quote_timesheet(tid) where id = tid;
  update bookings set status = 'timesheet_in', actual_minutes = worked where id = b.id;
  return tid;
end $function$;

-- 4. Accepting an offer didn't check for a clash, time marked unavailable, or the RSLI/TSLI rule (Assign now did).
create or replace function public.accept_offer(p_token text)
 returns bookings language plpgsql security definer set search_path to 'public' as $function$
declare o booking_offers; b bookings; why text; s timestamptz; e timestamptz; clash text;
begin
  select * into o from booking_offers where token = p_token for update;
  if not found then raise exception 'offer not found'; end if;
  if o.status <> 'sent' or (o.expires_at is not null and o.expires_at < now()) then raise exception 'offer no longer open'; end if;
  select * into b from bookings where id = o.booking_id for update;
  if b.status in ('cancelled', 'completed', 'timesheet_in', 'invoiced', 'paid') then
    update booking_offers set status = 'expired', responded_at = now() where id = o.id;
    raise exception 'offer no longer open';
  end if;
  why := private.profession_block(o.interpreter_id, b.support_type);
  if why is not null then raise exception '% – ask the bookings team to update your profile', why; end if;
  why := private.level_block(o.interpreter_id, b.id);
  if why is not null then raise exception '%', why; end if;
  why := private.compliance_block(o.interpreter_id, b.start_date, b.support_type);
  if why is not null then raise exception '% – upload your renewed document in the portal, then ask the bookings team to re-offer', why; end if;
  s := b.starts_at; e := b.starts_at + make_interval(mins => coalesce(b.duration_minutes, 60));
  if s is not null then
    select reference into clash from bookings x where x.id <> b.id and o.interpreter_id in (x.interpreter_id, x.coworker_id) and x.status <> 'cancelled'
      and x.starts_at < e and x.starts_at + make_interval(mins => coalesce(x.duration_minutes, 60)) > s limit 1;
    if clash is not null then raise exception 'You''re already booked then (%)', clash; end if;
    if exists (select 1 from availability a where a.interpreter_id = o.interpreter_id and a.kind = 'unavailable' and a.starts_at < e and a.ends_at > s) then
      raise exception 'You''ve marked yourself unavailable then. Change your availability first if you can do it.'; end if;
  end if;
  if o.interpreter_id in (b.interpreter_id, b.coworker_id) then raise exception 'you are already on this booking'; end if;
  if b.interpreter_id is not null and (b.interpreters_needed = 1 or b.coworker_id is not null) then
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

-- 10. App bookings: no length limits, no address check for in-person, and long sessions didn't get a co-worker.
create or replace function private.check_booking_input(p jsonb, svc service) returns int
language plpgsql immutable set search_path to 'public' as $function$
declare dur int := coalesce(nullif(p->>'duration_minutes','')::int, 60);
begin
  if dur < 15 or dur > 720 then raise exception 'the length needs to be between 15 minutes and 12 hours'; end if;
  if svc = 'onsite' and coalesce(btrim(p->>'address'), '') = '' and coalesce(btrim(p->>'postcode'), '') = '' then
    raise exception 'please add the address for an in-person booking'; end if;
  return dur;
end $function$;
-- same rule as the website form: over 2 hours needs two interpreters/CSWs working together (not note-takers)
create or replace function private.people_needed(dur int, st support_type) returns int
language sql immutable as $$ select case when dur > 120 and st <> 'note_taker' then 2 else 1 end $$;

create or replace function public.create_booking(p jsonb)
 returns text language plpgsql security definer set search_path to 'public' as $function$
declare me people; ref text; svc service; dur int; st support_type;
begin
  select * into me from people where auth_user_id = auth.uid();
  if me.id is null then raise exception 'not signed in'; end if;
  svc := (p->>'service')::service;
  if svc not in ('onsite','remote') then raise exception 'choose in person or remote'; end if;
  if (p->>'start_date') is null or (p->>'start_time') is null then raise exception 'date and time are required'; end if; if ((p->>'start_date') || ' ' || (p->>'start_time'))::timestamp < (now() at time zone 'Europe/London') then raise exception 'the booking needs to be in the future'; end if;
  dur := private.check_booking_input(p, svc);
  st := coalesce(nullif(p->>'support_type','')::support_type, 'interpreter');
  ref := 'CBSL-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 6));
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time,
    duration_minutes, address, town, postcode, platform, meeting_link, interpreter_preference, interpreters_needed, notes, booking_purpose, summary,
    client_id, client_name, client_email, client_phone, organisation, deaf_person_name)
  values (ref, 'app', 'requested', svc, st,
    coalesce((p->>'appointment_type')::appointment_type, 'other'), (p->>'start_date')::date, p->>'start_time',
    dur, p->>'address', p->>'town', p->>'postcode',
    nullif(p->>'platform','')::platform, p->>'meeting_link', coalesce(nullif(p->>'interpreter_preference','')::interpreter_pref, 'any'),
    private.people_needed(dur, st),
    p->>'notes', nullif(p->>'booking_purpose', ''), left(nullif(btrim(p->>'summary'), ''), 500), me.id, trim(coalesce(me.first_name,'') || ' ' || coalesce(me.last_name,'')), me.email, me.phone,
    me.organisation, coalesce(nullif(p->>'deaf_person_name',''), trim(coalesce(me.first_name,'') || ' ' || coalesce(me.last_name,''))));
  return ref;
end $function$;

-- 11. Organisation bookings: same checks, interpreters_needed can't be set to any number, and the booker now gets the "we've got your request" message.
create or replace function public.org_create_booking(p jsonb)
 returns text language plpgsql security definer set search_path to 'public' as $function$
declare me people; o organisations; c people; ref text; svc service; dur int; st support_type;
begin
  select * into me from people where auth_user_id = auth.uid();
  if me.id is null or me.organisation_id is null or not me.org_admin then raise exception 'not an organisation account'; end if;
  select * into o from organisations where id = me.organisation_id;
  svc := (p->>'service')::service;
  if svc not in ('onsite','remote') then raise exception 'choose in person or remote'; end if;
  if (p->>'start_date') is null or (p->>'start_time') is null then raise exception 'date and time are required'; end if; if ((p->>'start_date') || ' ' || (p->>'start_time'))::timestamp < (now() at time zone 'Europe/London') then raise exception 'the booking needs to be in the future'; end if;
  dur := private.check_booking_input(p, svc);
  st := coalesce(nullif(p->>'support_type','')::support_type, 'interpreter');
  if nullif(p->>'client_id','') is not null then
    select * into c from people where id = (p->>'client_id')::uuid and organisation_id = me.organisation_id;
    if c.id is null then raise exception 'that person is not in your team'; end if;
  elsif coalesce(trim(p->>'deaf_person_name'),'') = '' then raise exception 'who is the booking for?';
  end if;
  ref := 'CBSL-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 6));
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time,
    duration_minutes, address, town, postcode, platform, meeting_link, interpreter_preference, interpreters_needed, notes, booking_purpose, summary,
    booker_id, client_id, client_name, client_email, client_phone, deaf_person_name,
    organisation_id, organisation, po_number, invoice_email, funding_type)
  values (ref, 'web_form', 'requested', svc, st,
    coalesce(nullif(p->>'appointment_type','')::appointment_type, 'work'), (p->>'start_date')::date, p->>'start_time',
    dur, p->>'address', p->>'town', p->>'postcode',
    nullif(p->>'platform','')::platform, p->>'meeting_link', coalesce(nullif(p->>'interpreter_preference','')::interpreter_pref, 'any'),
    greatest(private.people_needed(dur, st), least(coalesce(nullif(p->>'interpreters_needed','')::int, 1), 2)),
    p->>'notes', nullif(p->>'booking_purpose', ''), left(nullif(btrim(p->>'summary'), ''), 500),
    me.id, c.id,
    coalesce(nullif(trim(coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'')), ''), p->>'deaf_person_name'),
    c.email, c.phone,
    coalesce(nullif(trim(coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'')), ''), p->>'deaf_person_name'),
    o.id, o.name, coalesce(nullif(p->>'po_number',''), o.default_po), o.invoice_email, 'employer');
  return ref;
end $function$;

-- 11 + 12. "We've got your request" message: organisation bookings (they have a booker) now get it; website-form bookings
-- get it too once messages.ack_web_form is true (turn that on when the CRM's booking-confirmation workflow is switched off,
-- so nobody gets two emails). Until then the CRM workflow keeps sending its own email for website bookings.
create or replace function private.booking_messages_inner(p_op text, nb bookings, ob bookings)
 returns void language plpgsql security definer set search_path to 'public' as $function$
declare r record; cfg jsonb := coalesce((select value from app_settings where key = 'messages'), '{}'); changes text[] := '{}';
begin
  if coalesce(cfg->>'mode', 'test') = 'off' then return; end if;
  if p_op = 'INSERT' then
    if (nb.source <> 'web_form' or nb.booker_id is not null or coalesce((cfg->>'ack_web_form')::boolean, false))
       and coalesce((cfg->>'acknowledge_requests')::boolean, true) and nb.status = 'requested'
       and coalesce(current_setting('clickbsl.skip_ack', true), '') <> 'on' then
      for r in select * from private.booking_recipients(nb) where role in ('client', 'booker') loop
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'requested', now());
      end loop;
    end if;
    if nb.status = 'confirmed' then perform private.plan_reminders(nb); end if;
    return;
  end if;

  if nb.status = 'cancelled' and ob.status is distinct from 'cancelled' then
    update messages set status = 'cancelled' where booking_id = nb.id and status = 'scheduled';
    for r in select * from private.booking_recipients(ob) loop
      if r.role in ('client', 'booker') or ob.status in ('confirmed', 'in_progress') then
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'cancelled', now());
      end if;
    end loop;
    return;
  end if;

  if nb.status = 'confirmed' and ob.status is distinct from 'confirmed' then
    for r in select * from private.booking_recipients(nb) where role in ('client', 'booker') loop
      perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'confirmed', now());
    end loop;
    perform private.plan_reminders(nb);
    return;
  end if;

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
      for r in select * from private.booking_recipients(ob) o where o.role in ('interpreter', 'coworker') and o.person_id not in (select x.person_id from private.booking_recipients(nb) x where x.person_id is not null) loop
        perform private.queue_message(nb, r.role, r.person_id, r.name, r.email, r.phone, 'cancelled', now(), null, jsonb_build_object('removed', true));
      end loop;
      if changes && array['time', 'professional'] then perform private.plan_reminders(nb); end if;
    end if;
  end if;

  if nb.status is distinct from ob.status and nb.status not in ('confirmed', 'in_progress') then
    update messages set status = 'cancelled' where booking_id = nb.id and kind = 'reminder' and status = 'scheduled';
  end if;
  return;
end $function$;

-- set_messages_settings: switching mode or test recipients is admin-only (the settings guard enforces it; this gives a clear message first)
create or replace function public.set_messages_settings(p jsonb)
 returns jsonb language plpgsql security definer set search_path to 'public' as $function$
declare cur jsonb; nxt jsonb;
begin
  if not private.is_staff() then raise exception 'Staff only'; end if;
  if (p ? 'mode' or p ? 'test_recipients' or p ? 'ack_web_form') and not private.is_admin() then
    raise exception 'Only an admin can switch messages between off, test and live, or change who gets test messages'; end if;
  select value into cur from app_settings where key = 'messages';
  nxt := cur;
  if p ? 'mode' then
    if p->>'mode' not in ('off', 'test', 'live') then raise exception 'mode must be off, test or live'; end if;
    nxt := jsonb_set(nxt, '{mode}', to_jsonb(p->>'mode'));
  end if;
  if p ? 'test_recipients' then nxt := jsonb_set(nxt, '{test_recipients}', p->'test_recipients'); end if;
  if p ? 'ack_web_form' then nxt := jsonb_set(nxt, '{ack_web_form}', to_jsonb(coalesce((p->>'ack_web_form')::boolean, false))); end if;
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
  return nxt;
end $function$;
