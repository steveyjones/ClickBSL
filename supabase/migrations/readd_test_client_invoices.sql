-- 14 Dec 2026, Steve: re-add the test bookings and test invoices on Test Client (trainingguyfx@gmail.com).
-- The earlier test invoice INV-049-A-1-Dec was marked sent during the pack test, so it is voided and its
-- three bookings (TEST-0001..0003) go on a fresh draft. Two new late-November bookings (TEST-0004, TEST-0005)
-- give the test client a second invoice, like clients who have two in this batch.
alter table bookings disable trigger t_booking_messages;
do $$
declare fid uuid := '641643b2-caad-47fa-a065-e666063bd8fd'; pid uuid := '9b3b3ce5-7f1a-4db3-a2b9-70d7980bdd30';
  old uuid := 'f42c2237-7723-4216-9339-732bd9db8a21'; rc uuid := '2c0909e4-4cfa-42bb-90bc-c1bcbc1c0098'; r record; bid uuid;
begin
  update bookings set status = 'completed' where id in (select booking_id from ledger_entries where invoice_id = old) and status = 'invoiced';
  update ledger_entries set invoice_id = null, status = 'posted' where invoice_id = old;
  update invoices set status = 'void' where id = old;
  for r in select * from (values
    ('TEST-0004','2026-11-20','10:00',180,'onsite',180),
    ('TEST-0005','2026-11-24','14:00',120,'remote',120)
  ) v(ref, d, t, mins, svc, amt)
  loop
    insert into bookings(reference, status, source, service, support_type, appointment_type, start_date, start_time, starts_at, duration_minutes,
      actual_minutes, repeats, address, funding_type, funding_id, client_id, client_name, client_email, deaf_person_name, contact_preference,
      interpreter_name, interpreters_needed, interpreter_preference, charge_total, rate_card_id, notes)
    values (r.ref, 'completed', 'ops', r.svc::service, 'interpreter', 'other', r.d::date, r.t, (r.d||' '||r.t)::timestamp at time zone 'Europe/London',
      r.mins, r.mins, 'once', case when r.svc = 'onsite' then '1 Test Street, Exeter, EX1 1AA' end, 'atw', fid, pid,
      'Test Client (ClickBSL test)', 'trainingguyfx@gmail.com', 'Test Client (ClickBSL test)', 'email', 'Test Interpreter', 1, 'any', r.amt, rc,
      'TEST DATA for the Monday send test.')
    returning id into bid;
    insert into ledger_entries(reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description)
    values ('LE-'||r.ref||'-PS1', 'charge', 'debit', r.amt, r.mins, r.d::date, 'posted', bid, fid, r.ref, 'FA-TEST01', 'at £60.00/hr');
  end loop;
  perform private.create_invoices_core('2026-11-30', array['fund:'||fid], null);
  perform private.create_invoices_core('2026-12-10', array['fund:'||fid], null);
  update invoices set check_override = 'Steve 14 Dec 2026: first batch only, all checks lifted'
   where payer_key = 'fund:'||fid and status = 'draft';
end $$;
alter table bookings enable trigger t_booking_messages;
