-- Step 1 of 2 (safe on its own: only adds things). Clients' contact details never go to interpreters, and interpreters' never go to clients.
-- Go-live order: this file, then deploy the edge functions, merge the pages and update the app, then hide_contact_details_2_lock.sql.

-- What anyone who isn't staff reads bookings through. Contact, funding and charge details are blank for someone who is only
-- the interpreter / CSW / note-taker on the job. The interpreter's email, their fee, our costs and margins aren't in it at all.
create or replace view public.my_bookings with (security_barrier = true) as
select b.id, b.reference, b.status, b.source, b.service, b.support_type, b.appointment_type, b.booking_purpose, b.summary,
  b.start_date, b.start_time, b.starts_at, b.duration_minutes, b.actual_minutes, b.repeats, b.repeat_until, b.repeat_count, b.series_id, b.series_index,
  b.address, b.town, b.postcode, b.ask_for, b.platform, b.meeting_link, b.interpreter_preference, b.preferred_interpreter,
  b.organisation, b.organisation_id, b.client_id, b.booker_id, b.client_name, b.deaf_person_name,
  b.interpreter_id, b.coworker_id, b.interpreter_name, b.coworker_name, b.interpreters_needed, b.notes,
  b.cancelled_at, b.cancellation_reason, b.created_at, b.updated_at,
  case when v.customer then b.client_email end as client_email,
  case when v.customer then b.client_phone end as client_phone,
  case when v.customer then b.contact_preference end as contact_preference,
  case when v.customer then b.invoice_email end as invoice_email,
  case when v.customer then b.po_number end as po_number,
  case when v.customer then b.funding_type end as funding_type,
  case when v.customer then b.funding_id end as funding_id,
  case when v.customer then b.atw_reference end as atw_reference,
  case when v.customer then b.charge_total end as charge_total
from public.bookings b
cross join lateral (select coalesce((select private.is_staff())
    or b.client_id = (select (private.me()).id)
    or b.booker_id = (select (private.me()).id)
    or (b.organisation_id = (select private.my_org()) and (select private.is_org_admin())), false) as customer) v
where v.customer
   or b.interpreter_id = (select (private.me()).id)
   or b.coworker_id = (select (private.me()).id);
comment on view public.my_bookings is 'Bookings for clients, bookers, organisations and interpreters. Runs as its owner on purpose: it does its own access check and hides contact details.';
revoke all on public.my_bookings from public, anon, authenticated;
grant select on public.my_bookings to authenticated, service_role;

-- A private key that proves a background job was started by our own database, not by someone holding the public site key.
create table if not exists private.job_key (only_row boolean primary key default true check (only_row), key text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));
insert into private.job_key default values on conflict do nothing;
revoke all on private.job_key from public, anon, authenticated;

create or replace function public.job_key_ok(p_key text) returns boolean language sql stable security definer set search_path to '' as $$
  select exists (select 1 from private.job_key where key = p_key) $$;
revoke all on function public.job_key_ok(text) from public, anon, authenticated;
grant execute on function public.job_key_ok(text) to service_role;

-- private.call_fn as it is live, plus the x-job-key header. Its existing Authorization header is kept by editing the live definition.
do $$
declare d text := pg_get_functiondef('private.call_fn(text,jsonb)'::regprocedure); n text;
begin
  if d ~ 'x-job-key' then return; end if;
  n := replace(d, 'jsonb_build_object(''Content-Type'', ''application/json'',', 'jsonb_build_object(''Content-Type'', ''application/json'', ''x-job-key'', (select key from private.job_key),');
  if n = d then raise exception 'call_fn has changed: add the x-job-key header by hand'; end if;
  execute n;
end $$;

notify pgrst, 'reload schema';
