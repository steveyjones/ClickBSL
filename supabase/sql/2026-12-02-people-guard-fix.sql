-- Fix: the people guard called private.is_staff() even for the service role, which has no access to the
-- private schema, so every sync write to people (e.g. saving ghl_contact_id) failed silently.
create or replace function private.people_guard() returns trigger language plpgsql set search_path = public as $$
begin
  if coalesce(current_setting('app.bypass_people_guard', true), '') = 'on' then return new; end if;
  if auth.role() is distinct from 'authenticated' then return new; end if;
  if not private.is_staff() and
     (new.roles is distinct from old.roles or new.auth_user_id is distinct from old.auth_user_id or new.email is distinct from old.email
      or new.ghl_contact_id is distinct from old.ghl_contact_id or new.organisation_id is distinct from old.organisation_id or new.org_admin is distinct from old.org_admin) then
    raise exception 'not allowed';
  end if;
  return new;
end $$;
