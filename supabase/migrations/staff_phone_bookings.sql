-- Phone bookings: the bookings team creates a booking for a client from the Bookings page,
-- and can assign an interpreter or CSW straight away ("Assign now") when they have agreed by phone.
-- Assign now runs the same checks as an offer (profession, margin via the booking_offers triggers;
-- NRCPD / DBS / insurance; clashes and unavailable dates) and records an accepted offer as the audit trail.

-- UK numbers in +44 form (the CRM only takes E.164)
create or replace function private.uk_e164(p text) returns text
language sql immutable set search_path to '' as $$
  select case
    when p is null or btrim(p) = '' then null
    when regexp_replace(p, '[^0-9+]', '', 'g') ~ '^\+' then regexp_replace(p, '[^0-9+]', '', 'g')
    when regexp_replace(p, '[^0-9]', '', 'g') ~ '^44' then '+' || regexp_replace(p, '[^0-9]', '', 'g')
    when regexp_replace(p, '[^0-9]', '', 'g') ~ '^0' then '+44' || substr(regexp_replace(p, '[^0-9]', '', 'g'), 2)
    else regexp_replace(p, '[^0-9+]', '', 'g') end $$;

-- "Request received" is skipped when the team books and assigns in one go (the client gets "Booked" instead)
create or replace function private.booking_messages_inner(p_op text, nb bookings, ob bookings)
 returns void language plpgsql security definer set search_path to 'public' as $function$
declare r record; cfg jsonb := coalesce((select value from app_settings where key = 'messages'), '{}'); changes text[] := '{}';
begin
  if coalesce(cfg->>'mode', 'test') = 'off' then return; end if;
  if p_op = 'INSERT' then
    if nb.source <> 'web_form' and coalesce((cfg->>'acknowledge_requests')::boolean, true) and nb.status = 'requested'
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

-- Assign now: put an interpreter / CSW straight on a booking (they agreed by phone)
create or replace function public.staff_assign(p_booking uuid, p_person uuid, p_note text default null)
returns bookings language plpgsql security definer set search_path to 'public' as $$
declare b bookings; me people; why text; s timestamptz; e timestamptz; clash text; nm text; slot text;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can assign directly'; end if;
  me := private.me();
  select * into b from bookings where id = p_booking for update;
  if not found then raise exception 'booking not found'; end if;
  if b.status in ('cancelled', 'completed', 'timesheet_in', 'invoiced', 'paid') then raise exception 'This booking is % and can''t be assigned', b.status; end if;
  if b.interpreter_id is null then slot := 'lead';
  elsif b.interpreters_needed > 1 and b.coworker_id is null then slot := 'coworker';
  else raise exception 'This booking already has everyone it needs'; end if;
  if p_person in (b.interpreter_id, b.coworker_id) then raise exception 'They are already on this booking'; end if;
  select trim(concat_ws(' ', first_name, last_name)) into nm from people where id = p_person and 'interpreter' = any(roles);
  if nm is null then raise exception 'That person is not set up as an interpreter or CSW'; end if;
  why := private.compliance_block(p_person, b.start_date, b.support_type);
  if why is not null then raise exception '%: %', nm, why; end if;
  s := b.starts_at; e := b.starts_at + make_interval(mins => coalesce(b.duration_minutes, 60));
  if s is not null then
    select reference into clash from bookings x where x.id <> b.id and p_person in (x.interpreter_id, x.coworker_id) and x.status <> 'cancelled'
      and x.starts_at < e and x.starts_at + make_interval(mins => coalesce(x.duration_minutes, 60)) > s limit 1;
    if clash is not null then raise exception '% is already booked then (%)', nm, clash; end if;
    if exists (select 1 from availability a where a.interpreter_id = p_person and a.kind = 'unavailable' and a.starts_at < e and a.ends_at > s) then
      raise exception '% has marked themselves unavailable then', nm; end if;
  end if;
  -- audit trail as an accepted offer; its insert triggers check profession and margin (no offer email: only 'sent' offers alert)
  update booking_offers set status = 'accepted', responded_at = now(),
         reasons = coalesce(reasons, '{}') || ('Assigned directly by ' || coalesce(me.first_name, 'the team') || coalesce(': ' || nullif(btrim(p_note), ''), ''))
   where booking_id = b.id and interpreter_id = p_person and status = 'sent';
  if not found then
    insert into booking_offers (booking_id, interpreter_id, status, responded_at, reasons)
    values (b.id, p_person, 'accepted', now(), array['Assigned directly by ' || coalesce(me.first_name, 'the team') || coalesce(': ' || nullif(btrim(p_note), ''), '')]);
  end if;
  if slot = 'lead' then
    update bookings set interpreter_id = p_person, status = case when interpreters_needed = 1 then 'confirmed'::booking_status else status end
     where id = b.id returning * into b;
  else
    update bookings set coworker_id = p_person, status = 'confirmed' where id = b.id returning * into b;
  end if;
  if b.status = 'confirmed' then
    update booking_offers set status = 'withdrawn' where booking_id = b.id and status = 'sent';
  end if;
  update bookings set interpreter_name = (select concat_ws(' ', first_name, last_name) from people where id = b.interpreter_id),
                      interpreter_email = (select email from people where id = b.interpreter_id),
                      coworker_name = (select concat_ws(' ', first_name, last_name) from people where id = b.coworker_id)
   where id = b.id returning * into b;
  -- written confirmation to the interpreter / CSW (the client's "Booked" message comes from the bookings trigger)
  if coalesce((select value->>'mode' from app_settings where key = 'messages'), 'test') <> 'off' then
    perform private.queue_message(b, case when slot = 'lead' then 'interpreter' else 'coworker' end, p.id, trim(concat_ws(' ', p.first_name, p.last_name)), p.email, p.phone, 'confirmed', now())
       from people p where p.id = p_person;
  end if;
  return b;
end $$;

-- New booking from the Bookings page (phone or email bookings). Optionally assigns someone straight away.
create or replace function public.staff_create_booking(p jsonb)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare c people; f funding_accounts; ref text; svc service; bid uuid; em text; b bookings; who uuid; err text;
begin
  if not private.is_staff() then raise exception 'Only the bookings team can create bookings here'; end if;
  svc := nullif(p->>'service', '')::service;
  if svc is null or svc not in ('onsite', 'remote') then raise exception 'Choose in person or remote'; end if;
  if nullif(p->>'start_date', '') is null or coalesce(p->>'start_time', '') !~ '^\d{1,2}:\d{2}$' then raise exception 'Date and start time are needed'; end if;
  if ((p->>'start_date') || ' ' || (p->>'start_time'))::timestamp < (now() at time zone 'Europe/London') then raise exception 'The booking needs to be in the future'; end if;
  if svc = 'onsite' and coalesce(btrim(p->>'postcode'), '') = '' and coalesce(btrim(p->>'address'), '') = '' then raise exception 'Add the address for an in-person booking'; end if;

  -- the client: someone on file, or a new caller
  if nullif(p->>'client_id', '') is not null then
    select * into c from people where id = (p->>'client_id')::uuid;
    if c.id is null then raise exception 'Client not found'; end if;
  else
    if coalesce(btrim(p->>'first_name'), '') = '' then raise exception 'Choose a client, or enter the new caller''s name'; end if;
    em := lower(nullif(btrim(p->>'email'), ''));
    if em is null and coalesce(btrim(p->>'phone'), '') = '' then raise exception 'Add an email or mobile so we can send the confirmation'; end if;
    if em is not null then select * into c from people where lower(email) = em limit 1; end if;
    if c.id is null then
      insert into people (roles, first_name, last_name, email, phone, organisation, contact_preference)
      values ('{client}', btrim(p->>'first_name'), nullif(btrim(p->>'last_name'), ''), em, private.uk_e164(p->>'phone'), nullif(btrim(p->>'organisation'), ''),
              coalesce(nullif(p->>'contact_preference', '')::contact_pref, 'email'))
      returning * into c;
    elsif not ('client' = any(c.roles)) then
      update people set roles = array_append(roles, 'client') where id = c.id returning * into c;
    end if;
  end if;

  if nullif(p->>'funding_id', '') is not null then
    select * into f from funding_accounts where id = (p->>'funding_id')::uuid;
    if f.id is null then raise exception 'Funding not found'; end if;
  end if;

  ref := 'CBSL-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 6));
  if nullif(p->>'interpreter_id', '') is not null then perform set_config('clickbsl.skip_ack', 'on', true); end if;
  insert into bookings (reference, source, status, service, support_type, appointment_type, start_date, start_time, duration_minutes,
    address, town, postcode, ask_for, platform, meeting_link, interpreter_preference, preferred_interpreter, interpreters_needed, notes,
    client_id, client_name, client_email, client_phone, deaf_person_name, contact_preference,
    organisation_id, organisation, po_number, invoice_email, funding_id, funding_type, atw_reference)
  values (ref, 'ops', 'requested', svc, coalesce(nullif(p->>'support_type', '')::support_type, 'interpreter'),
    coalesce(nullif(p->>'appointment_type', '')::appointment_type, 'other'), (p->>'start_date')::date, p->>'start_time',
    greatest(coalesce(nullif(p->>'duration_minutes', '')::int, 60), 15),
    nullif(btrim(p->>'address'), ''), nullif(btrim(p->>'town'), ''), upper(nullif(btrim(p->>'postcode'), '')), nullif(btrim(p->>'ask_for'), ''),
    case when svc = 'remote' then coalesce(nullif(p->>'platform', '')::platform, 'clickbsl_video') end, nullif(btrim(p->>'meeting_link'), ''),
    coalesce(nullif(p->>'interpreter_preference', '')::interpreter_pref, 'any'), nullif(btrim(p->>'preferred_interpreter'), ''),
    least(greatest(coalesce(nullif(p->>'interpreters_needed', '')::int, 1), 1), 2), nullif(btrim(p->>'notes'), ''),
    c.id, nullif(trim(concat_ws(' ', c.first_name, c.last_name)), ''), c.email, c.phone,
    coalesce(nullif(btrim(p->>'deaf_person_name'), ''), nullif(trim(concat_ws(' ', c.first_name, c.last_name)), '')),
    coalesce(nullif(p->>'contact_preference', '')::contact_pref, c.contact_preference, 'email'),
    coalesce(f.organisation_id, c.organisation_id), coalesce(nullif(btrim(p->>'organisation'), ''), c.organisation),
    nullif(btrim(p->>'po_number'), ''), nullif(btrim(p->>'invoice_email'), ''), f.id,
    coalesce(nullif(p->>'funding_type', '')::booking_funding, case f.funding_type::text when 'atw' then 'atw'::booking_funding when 'subscription' then 'subscription'::booking_funding when 'employer_contract' then 'employer'::booking_funding when 'public_contract' then 'public_body'::booking_funding when 'prepaid_credit' then 'minutes'::booking_funding when 'payg' then 'minutes'::booking_funding end),
    f.atw_reference)
  returning id into bid;
  perform set_config('clickbsl.skip_ack', '', true);

  who := nullif(p->>'interpreter_id', '')::uuid;
  if who is not null then
    begin
      b := public.staff_assign(bid, who, nullif(p->>'assign_note', ''));
    exception when others then
      -- e.g. margin below target: keep the booking (unfilled) and say why; send the usual "request received"
      err := sqlerrm;
      select * into b from bookings where id = bid;
      if coalesce((select value->>'mode' from app_settings where key = 'messages'), 'test') <> 'off' then
        perform private.queue_message(b, r.role, r.person_id, r.name, r.email, r.phone, 'requested', now())
           from private.booking_recipients(b) r where r.role in ('client', 'booker');
      end if;
    end;
  else
    select * into b from bookings where id = bid;
  end if;
  return jsonb_build_object('id', b.id, 'reference', b.reference, 'status', b.status, 'client_id', c.id, 'assign_error', err);
end $$;

revoke all on function public.staff_assign(uuid, uuid, text) from public, anon;
revoke all on function public.staff_create_booking(jsonb) from public, anon;
grant execute on function public.staff_assign(uuid, uuid, text) to authenticated;
grant execute on function public.staff_create_booking(jsonb) to authenticated;
