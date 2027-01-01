-- 1. The database's own calls to ghl-sync, offer-alert and call-alert go through private.call_fn, which adds the job key.
--    Apply this BEFORE deploying those functions, or their calls are refused.
create or replace function private.notify_ghl_sync() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  perform private.call_fn('ghl-sync', jsonb_build_object('table', tg_table_name, 'id', new.id));
  return new;
end $$;

create or replace function private.notify_offer_alert() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  perform private.call_fn('offer-alert', jsonb_build_object('id', new.id));
  return new;
end $$;

create or replace function private.notify_call_alert() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  perform private.call_fn('call-alert', jsonb_build_object('id', new.id));
  return new;
end $$;

-- 2. An organisation's own admin can edit its invoice email, default PO and billing address, but only staff set its price card,
--    contract reference, notes and CRM link.
create or replace function private.organisations_guard() returns trigger
language plpgsql security definer set search_path to '' as $$
begin
  if auth.uid() is not null and not private.is_staff()
     and (new.rate_card_id, new.contract_reference, new.notes, new.ghl_company_id)
         is distinct from (old.rate_card_id, old.contract_reference, old.notes, old.ghl_company_id) then
    raise exception 'Only ClickBSL staff can change this' using errcode = '42501';
  end if;
  return new;
end $$;

drop trigger if exists organisations_guard on public.organisations;
create trigger organisations_guard before update on public.organisations
  for each row execute function private.organisations_guard();
