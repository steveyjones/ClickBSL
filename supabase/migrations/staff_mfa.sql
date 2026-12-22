-- Staff two-step sign-in (authenticator app). Applied 3 Dec 2026 as staff_mfa.
-- Staff = ops, finance, admin. Staff powers (private.is_staff / is_finance) need an aal2 session
-- once the person has a verified authenticator, or always when app_settings.security.staff_mfa_required is true.
insert into public.app_settings (key, value) values ('security', '{"staff_mfa_required": false}') on conflict (key) do nothing;

create or replace function private.staff_mfa_ok() returns boolean
language sql stable security definer set search_path to '' as $$
  select coalesce(auth.jwt()->>'aal', '') = 'aal2'
    or (not exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified')
        and not coalesce((select (value->>'staff_mfa_required')::boolean from public.app_settings where key = 'security'), false))
$$;

create or replace function private.is_staff() returns boolean
language sql stable security definer set search_path to 'public' as $$
  select coalesce((select roles && '{ops,finance,admin}' from people where auth_user_id = auth.uid()), false) and private.staff_mfa_ok() $$;

create or replace function private.is_finance() returns boolean
language sql stable security definer set search_path to '' as $$
  select exists (select 1 from public.people where auth_user_id = auth.uid() and (roles && array['finance','admin']::public.person_role[]))
    and private.staff_mfa_ok() $$;

create or replace function public.my_access() returns jsonb
language sql stable security definer set search_path to '' as $$
  select jsonb_build_object(
    'aal', coalesce(auth.jwt()->>'aal', 'aal1'),
    'has_authenticator', exists (select 1 from auth.mfa_factors f where f.user_id = auth.uid() and f.status = 'verified'),
    'mfa_required', coalesce((select (value->>'staff_mfa_required')::boolean from public.app_settings where key = 'security'), false),
    'staff', private.is_staff(), 'finance', private.is_finance()) $$;
revoke all on function public.my_access() from public, anon;
grant execute on function public.my_access() to authenticated;

-- Turn on strict mode once every staff member has set up their authenticator:
--   update app_settings set value = jsonb_set(value, '{staff_mfa_required}', 'true') where key = 'security';
