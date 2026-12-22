-- Step 2 of 2. Run only when the new pages are live and nobody is on an app build that reads the bookings table directly
-- (older builds would show no bookings). From here only staff can read public.bookings; everyone else uses public.my_bookings.
drop policy if exists bookings_org_read on public.bookings;
drop policy if exists bookings_read on public.bookings;
create policy bookings_read on public.bookings for select to authenticated using (private.is_staff());

-- these two looked in the bookings table as the signed-in person
drop policy if exists ledger_org_read on public.ledger_entries;
create policy ledger_org_read on public.ledger_entries for select to authenticated using (
  private.is_org_admin() and (funding_id in (select id from public.funding_accounts where organisation_id = private.my_org())
    or booking_id in (select id from public.my_bookings where organisation_id = private.my_org())));

drop policy if exists series_read on public.booking_series;
create policy series_read on public.booking_series for select to authenticated using (
  private.is_staff() or client_id = (private.me()).id or booker_id = (private.me()).id
  or (organisation_id is not null and organisation_id = private.my_org() and private.is_org_admin())
  or exists (select 1 from public.my_bookings b where b.series_id = booking_series.id and (private.me()).id in (b.interpreter_id, b.coworker_id)));
