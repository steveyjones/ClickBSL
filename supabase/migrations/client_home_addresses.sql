-- Clients' home addresses, for Access to Work invoices (AtW asks for the client's AtW number and home address).
-- Kept in its own table so that only office staff can read it: not interpreters, not organisation admins
-- (who can read some rows of public.people), and not the client dashboards.
-- No data here: addresses are loaded separately and must never be committed to this repository.
create table if not exists public.client_home_addresses (
  person_id    uuid primary key references public.people(id) on delete cascade,
  address_line text not null,
  postcode     text not null,
  source       text,
  updated_at   timestamptz not null default now()
);

alter table public.client_home_addresses enable row level security;
revoke all on public.client_home_addresses from anon;

drop policy if exists client_home_addresses_staff on public.client_home_addresses;
create policy client_home_addresses_staff on public.client_home_addresses
  for all to authenticated using (private.is_staff()) with check (private.is_staff());

comment on table public.client_home_addresses is 'Client home address for AtW invoices. Office staff only (RLS). finance-crm reads it with the service role.';
