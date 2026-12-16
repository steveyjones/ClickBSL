-- Bank details for interpreters, CSWs and note-takers (16 Dec 2026, Steve: "yes", all 3 types).
-- Workers add and change their own details in the Interpreter portal; finance can add them too (e.g. copying from Revolut).
-- The details live in the private schema, which the website can't read directly. Only these functions reach them:
--   my_bank_details()                    the worker's own details, masked
--   set_my_bank_details(name, sort, acc)  the worker saves their own details
--   finance_bank_details_list()          finance: everyone's details, masked, with when they last changed
--   finance_bank_details(ids)            finance: full details, for the pay run's Revolut file
--   finance_set_bank_details(id, ...)    finance adds or corrects someone's details
-- Every change is logged (private.bank_details_history) and emails finance (app_settings.finance.notify_emails) and the
-- worker (a confirmation, so they find out if someone else changed them). The emails go through public.messages /
-- send-messages (kind 'bank_details'), so the usual test mode applies to the worker's copy.

create table if not exists private.bank_details (
  person_id uuid primary key references public.people(id) on delete cascade,
  account_name text not null check (length(trim(account_name)) between 2 and 70),
  sort_code text not null check (sort_code ~ '^[0-9]{6}$'),
  account_number text not null check (account_number ~ '^[0-9]{8}$'),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.people(id) on delete set null
);
create table if not exists private.bank_details_history (
  id bigint generated always as identity primary key,
  person_id uuid not null references public.people(id) on delete cascade,
  account_name text, sort_code text, account_number text,           -- the new details
  old_account_name text, old_sort_code text, old_account_number text, -- what they replaced (null for the first time)
  changed_at timestamptz not null default now(),
  changed_by uuid references public.people(id) on delete set null,
  source text not null check (source in ('worker', 'finance'))
);
create index if not exists bank_details_history_person on private.bank_details_history (person_id, changed_at desc);
revoke all on private.bank_details, private.bank_details_history from public, anon, authenticated;

create or replace function private.mask_sort(s text) returns text language sql immutable as $$
  select case when s is null then null else '••-••-' || right(s, 2) end $$;
create or replace function private.mask_account(a text) returns text language sql immutable as $$
  select case when a is null then null else '••••' || right(a, 4) end $$;

-- the one place details are checked, saved, logged and announced
create or replace function private.save_bank_details(p_person uuid, p_name text, p_sort text, p_account text, p_by uuid, p_source text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
declare
  nm text := regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g');
  sc text := regexp_replace(coalesce(p_sort, ''), '[^0-9]', '', 'g');
  ac text := regexp_replace(coalesce(p_account, ''), '[^0-9]', '', 'g');
  old private.bank_details; w people; by_name text; fin jsonb; r record; masked jsonb;
begin
  select * into w from people where id = p_person;
  if w.id is null then raise exception 'Person not found'; end if;
  if not ('interpreter' = any(w.roles)) then raise exception 'Bank details are only kept for interpreters, CSWs and note-takers'; end if;
  if length(nm) < 2 then raise exception 'Add the name on the account'; end if;
  if length(nm) > 70 then raise exception 'The account name is too long'; end if;
  if length(sc) <> 6 then raise exception 'The sort code should be 6 numbers, like 12-34-56'; end if;
  if length(ac) <> 8 then raise exception 'The account number should be 8 numbers'; end if;

  select * into old from private.bank_details where person_id = p_person;
  if old.person_id is not null and old.account_name = nm and old.sort_code = sc and old.account_number = ac then
    return jsonb_build_object('changed', false);
  end if;
  insert into private.bank_details (person_id, account_name, sort_code, account_number, updated_at, updated_by)
  values (p_person, nm, sc, ac, now(), p_by)
  on conflict (person_id) do update set account_name = excluded.account_name, sort_code = excluded.sort_code,
    account_number = excluded.account_number, updated_at = now(), updated_by = excluded.updated_by;
  insert into private.bank_details_history (person_id, account_name, sort_code, account_number, old_account_name, old_sort_code, old_account_number, changed_by, source)
  values (p_person, nm, sc, ac, old.account_name, old.sort_code, old.account_number, p_by, p_source);

  select coalesce(nullif(trim(concat_ws(' ', first_name, last_name)), ''), email) into by_name from people where id = p_by;
  masked := jsonb_build_object('worker', trim(concat_ws(' ', w.first_name, w.last_name)), 'account_name', nm,
    'sort', private.mask_sort(sc), 'account', private.mask_account(ac),
    'old_sort', private.mask_sort(old.sort_code), 'old_account', private.mask_account(old.account_number),
    'first', old.person_id is null, 'source', p_source, 'by', by_name, 'at', to_char(now() at time zone 'Europe/London', 'FMDD Mon YYYY, HH24:MI'));

  -- the worker: a confirmation, so a change they didn't make doesn't go unnoticed
  if w.email is not null then
    insert into messages (booking_id, person_id, role, kind, channel, to_name, to_email, to_phone, send_at, detail, dedupe_key)
    values (null, w.id, 'interpreter', 'bank_details', 'email', trim(concat_ws(' ', w.first_name, w.last_name)), w.email, null, now(),
            masked || jsonb_build_object('to', 'worker'), 'bank:' || w.id || ':' || extract(epoch from clock_timestamp())::text || ':worker');
  end if;
  -- finance: every change, so nobody is paid into an account they didn't ask for
  select value into fin from app_settings where key = 'finance';
  for r in select distinct lower(e) as email from jsonb_array_elements_text(coalesce(fin->'notify_emails', '[]')) e loop
    insert into messages (booking_id, person_id, role, kind, channel, to_name, to_email, to_phone, send_at, detail, dedupe_key)
    values (null, null, 'staff', 'bank_details', 'email', 'Finance', r.email, null, now(),
            masked || jsonb_build_object('to', 'finance'), 'bank:' || w.id || ':' || extract(epoch from clock_timestamp())::text || ':' || r.email);
  end loop;
  return jsonb_build_object('changed', true, 'sort', private.mask_sort(sc), 'account', private.mask_account(ac), 'account_name', nm);
end $$;
revoke all on function private.save_bank_details(uuid, text, text, text, uuid, text) from public, anon, authenticated;

-- ---- worker ----
create or replace function public.my_bank_details() returns jsonb
language sql stable security definer set search_path to 'public' as $$
  select coalesce((select jsonb_build_object('account_name', b.account_name, 'sort', private.mask_sort(b.sort_code),
      'account', private.mask_account(b.account_number), 'updated_at', b.updated_at,
      'by_finance', b.updated_by is distinct from p.id)
    from people p join private.bank_details b on b.person_id = p.id where p.auth_user_id = auth.uid()), '{}'::jsonb) $$;
revoke all on function public.my_bank_details() from public, anon;
grant execute on function public.my_bank_details() to authenticated;

create or replace function public.set_my_bank_details(p_account_name text, p_sort_code text, p_account_number text) returns jsonb
language plpgsql security definer set search_path to 'public' as $$
declare me uuid := (select id from people where auth_user_id = auth.uid());
begin
  if me is null then raise exception 'Please sign in again'; end if;
  -- a few changes a day at most: enough for a typo, not for someone working through guesses
  if (select count(*) from private.bank_details_history where person_id = me and changed_at > now() - interval '1 day') >= 3 then
    raise exception 'You''ve changed your bank details several times today. Please contact the team to change them again.';
  end if;
  return private.save_bank_details(me, p_account_name, p_sort_code, p_account_number, me, 'worker');
end $$;
revoke all on function public.set_my_bank_details(text, text, text) from public, anon;
grant execute on function public.set_my_bank_details(text, text, text) to authenticated;

-- ---- finance ----
create or replace function public.finance_bank_details_list() returns table (person_id uuid, account_name text, sort text, account text,
  updated_at timestamptz, updated_by_name text, changes_90d int)
language plpgsql stable security definer set search_path to 'public' as $$
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  return query
    select b.person_id, b.account_name, private.mask_sort(b.sort_code), private.mask_account(b.account_number), b.updated_at,
           nullif(trim(concat_ws(' ', u.first_name, u.last_name)), ''),
           (select count(*)::int from private.bank_details_history h where h.person_id = b.person_id and h.changed_at > now() - interval '90 days')
      from private.bank_details b left join people u on u.id = b.updated_by;
end $$;
revoke all on function public.finance_bank_details_list() from public, anon;
grant execute on function public.finance_bank_details_list() to authenticated;

create or replace function public.finance_bank_details(p_people uuid[]) returns table (person_id uuid, account_name text, sort_code text, account_number text, updated_at timestamptz)
language plpgsql stable security definer set search_path to 'public' as $$
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  return query select b.person_id, b.account_name, b.sort_code, b.account_number, b.updated_at
    from private.bank_details b where b.person_id = any(p_people);
end $$;
revoke all on function public.finance_bank_details(uuid[]) from public, anon;
grant execute on function public.finance_bank_details(uuid[]) to authenticated;

create or replace function public.finance_set_bank_details(p_person uuid, p_account_name text, p_sort_code text, p_account_number text) returns jsonb
language plpgsql security definer set search_path to 'public' as $$
begin
  if not private.is_finance() then raise exception 'Finance only'; end if;
  return private.save_bank_details(p_person, p_account_name, p_sort_code, p_account_number, (select id from people where auth_user_id = auth.uid()), 'finance');
end $$;
revoke all on function public.finance_set_bank_details(uuid, text, text, text) from public, anon;
grant execute on function public.finance_set_bank_details(uuid, text, text, text) to authenticated;
