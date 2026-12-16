-- Sabrina's tester feedback (16 Dec 2026), approved by Steve:
--   * Electronic note-taker as a third type of support (follows the CSW rules: DBS and insurance, no NRCPD)
--   * RSLI / TSLI on interpreters; a TSLI can't be offered or assigned restricted work
--   * Bookings record what kind of booking it is (booking_purpose) and a one-line summary
-- New enum values are compared as text in this file, so the whole migration can run in one transaction.

alter type public.support_type add value if not exists 'note_taker';

alter table public.people
  add column if not exists interpreter_level text check (interpreter_level in ('RSLI', 'TSLI'));
alter table public.bookings
  add column if not exists booking_purpose text,   -- key from PURPOSES in src/shell.html and site/src/start.html
  add column if not exists summary text;            -- one line from the client or the bookings team

-- Booking purposes a trainee (TSLI) can't take. Legal appointments are blocked as well (see level_block).
insert into public.app_settings (key, value) values ('tsli_restricted', '["surgery", "mental_health", "legal", "police"]')
  on conflict (key) do nothing;

-- 'interpreter' / 'CSW' / 'electronic note-taker', or with an article for sentences.
create or replace function private.support_label(p text, p_article boolean default false)
returns text language sql immutable set search_path to '' as $$
  select case coalesce(p, 'interpreter')
    when 'csw' then case when p_article then 'a CSW' else 'CSW' end
    when 'note_taker' then case when p_article then 'an electronic note-taker' else 'electronic note-taker' end
    else case when p_article then 'an interpreter' else 'interpreter' end end $$;

create or replace function private.profession_block(p_person uuid, p_support public.support_type)
returns text language sql stable security definer set search_path to 'public' as $$
  select case when not (coalesce(p_support, 'interpreter') = any(p.professions))
    then 'Not set up as ' || private.support_label(coalesce(p_support::text, 'interpreter'), true) end
  from people p where p.id = p_person $$;

-- Why this interpreter's level stops them taking this booking (null = fine).
create or replace function private.level_block(p_person uuid, p_booking uuid)
returns text language sql stable security definer set search_path to 'public' as $$
  select case when coalesce(b.support_type::text, 'interpreter') = 'interpreter' and p.interpreter_level = 'TSLI'
      and (b.appointment_type::text = 'legal'
           or b.booking_purpose = any(array(select jsonb_array_elements_text(coalesce((select value from app_settings where key = 'tsli_restricted'), '[]')))))
    then 'Trainee interpreter (TSLI): can''t take this type of booking' end
  from people p, bookings b where p.id = p_person and b.id = p_booking $$;

create or replace function private.offer_profession_check() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare why text;
begin
  select coalesce(private.profession_block(new.interpreter_id, b.support_type), private.level_block(new.interpreter_id, b.id))
    into why from bookings b where b.id = new.booking_id;
  if why is not null then raise exception '%', why; end if;
  return new;
end $$;

-- Small edits to existing functions, made in place so nothing else in them changes.
-- Each edit must match exactly once, or the migration stops.
create or replace function pg_temp.patch(sig text, a text, b text) returns void language plpgsql as $$
declare d text := pg_get_functiondef(sig::regprocedure); n int;
begin
  n := (length(d) - length(replace(d, a, ''))) / length(a);
  if n <> 1 then raise exception 'patch % expected 1 match, found %: %', sig, n, a; end if;
  execute replace(d, a, b);
end $$;

-- price: a note-taker line falls back to the CSW line, then the interpreter line
select pg_temp.patch('private.price_session(jsonb, text, text, text, integer, timestamptz, timestamptz, boolean)',
  $x$ln := coalesce(pr->'lines'->(p_support || '.' || p_service), pr->'lines'->('interpreter.' || p_service), '{}');$x$,
  $x$ln := coalesce(pr->'lines'->(p_support || '.' || p_service), case when p_support = 'note_taker' then pr->'lines'->('csw.' || p_service) end, pr->'lines'->('interpreter.' || p_service), '{}');$x$);

-- wording
select pg_temp.patch('public.accept_call(uuid)',
  $x$case when c.support_type = 'csw' then 'a CSW' else 'an interpreter' end$x$,
  $x$private.support_label(c.support_type::text, true)$x$);
select pg_temp.patch('public.amend_booking(uuid, jsonb)',
  $x$case when b.support_type = 'csw' then 'CSW' else 'interpreter' end$x$,
  $x$private.support_label(b.support_type::text)$x$);

-- Assign now: same type and level checks as offers
select pg_temp.patch('public.staff_assign(uuid, uuid, text)',
  $x$why := private.compliance_block(p_person, b.start_date, b.support_type);$x$,
  $x$why := coalesce(private.profession_block(p_person, b.support_type), private.level_block(p_person, b.id), private.compliance_block(p_person, b.start_date, b.support_type));$x$);

-- only staff can change someone's RSLI / TSLI level
select pg_temp.patch('private.people_guard()',
  $x$or new.csw_skills is distinct from old.csw_skills)$x$,
  $x$or new.csw_skills is distinct from old.csw_skills or new.interpreter_level is distinct from old.interpreter_level)$x$);

-- booking purpose and summary on every way of creating a booking
select pg_temp.patch('public.staff_create_booking(jsonb)',
  $x$interpreter_preference, preferred_interpreter, interpreters_needed, notes,$x$,
  $x$interpreter_preference, preferred_interpreter, interpreters_needed, notes, booking_purpose, summary,$x$);
select pg_temp.patch('public.staff_create_booking(jsonb)',
  $x$nullif(btrim(p->>'notes'), ''),$x$,
  $x$nullif(btrim(p->>'notes'), ''), nullif(p->>'booking_purpose', ''), left(nullif(btrim(p->>'summary'), ''), 500),$x$);
select pg_temp.patch('public.org_create_booking(jsonb)',
  $x$interpreter_preference, interpreters_needed, notes,$x$,
  $x$interpreter_preference, interpreters_needed, notes, booking_purpose, summary,$x$);
select pg_temp.patch('public.org_create_booking(jsonb)',
  $x$coalesce((p->>'interpreters_needed')::int, 1), p->>'notes',$x$,
  $x$coalesce((p->>'interpreters_needed')::int, 1), p->>'notes', nullif(p->>'booking_purpose', ''), left(nullif(btrim(p->>'summary'), ''), 500),$x$);
select pg_temp.patch('public.create_booking(jsonb)',
  $x$interpreter_preference, notes,$x$,
  $x$interpreter_preference, notes, booking_purpose, summary,$x$);
select pg_temp.patch('public.create_booking(jsonb)',
  $x$p->>'notes', me.id,$x$,
  $x$p->>'notes', nullif(p->>'booking_purpose', ''), left(nullif(btrim(p->>'summary'), ''), 500), me.id,$x$);
