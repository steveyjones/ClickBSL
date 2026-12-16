alter table bookings disable trigger t_booking_messages;
alter table bookings disable trigger sync_ins;
alter table bookings disable trigger sync_upd;
alter table ledger_entries disable trigger sync_ins;
alter table ledger_entries disable trigger sync_upd;
do $$
declare pid uuid; fid uuid; bid uuid; r record; rc uuid := '2c0909e4-4cfa-42bb-90bc-c1bcbc1c0098';
begin
  insert into people(first_name, last_name, email, roles, contact_preference)
  values ('Harley', 'Jackson', 'harley@positivesigns.uk', '{client}', 'email') returning id into pid;
  insert into funding_accounts(reference, holder_id, holder_name, funding_type, status, payer_organisation, hourly_rate, rate_card_id,
    services_allowed, opening_used, notes)
  values ('FA-HJAC01', pid, 'Harley Jackson', 'atw', 'active', 'Access to Work', 50, rc, '{onsite,remote,on_demand}', 0,
    'Added 14 Dec 2026 at Steve''s request (name and email only). Not in any PS sub-account; no AtW reference, award amount, dates or manager on file. Rate £50/hr = what PS charged (PS exports INV-02452-A and INV-02492-A). PS address: 1a St Lawrence Road, Upminster, Essex RM14 2TX.')
  returning id into fid;
  for r in select * from (values
    ('60813803839','2026-11-18','09:00',480,480,'onsite','INV-02452-A',400),
    ('60815547609','2026-11-19','09:00',180,240,'remote','INV-02452-A',200),
    ('60814152591','2026-11-25','09:00',480,480,'onsite','INV-02452-A',400),
    ('60815896366','2026-11-26','09:00',180,240,'remote','INV-02452-A',200),
    ('63059545741','2026-12-02','09:00',480,480,'onsite','INV-02492-A',400),
    ('63060966279','2026-12-03','09:00',180,240,'remote','INV-02492-A',200),
    ('63059900874','2026-12-09','09:00',480,480,'onsite','INV-02492-A',400),
    ('63061321416','2026-12-10','09:00',180,240,'remote','INV-02492-A',200)
  ) v(aid, d, t, dur, bill, svc, psinv, amt)
  loop
    insert into bookings(reference, status, source, service, support_type, appointment_type, start_date, start_time, starts_at, duration_minutes,
      actual_minutes, repeats, address, funding_type, funding_id, client_id, client_name, deaf_person_name, contact_preference, interpreter_name,
      interpreters_needed, interpreter_preference, charge_total, rate_card_id, notes)
    values ('PS-'||r.aid, 'completed', 'psim_import', r.svc::service, 'interpreter', 'other', r.d::date, r.t, (r.d||' '||r.t)::timestamp at time zone 'Europe/London',
      r.dur, r.bill, 'once', case when r.svc='onsite' then 'England, CM1 4LN, United Kingdom' end, 'atw', fid, pid, 'Harley Jackson', 'Harley Jackson',
      'email', 'Christopher Golightley', 1, 'any', r.amt, rc,
      'Imported from Positive Signs '||r.psinv||'. PS charged £'||to_char(r.amt,'FM990.00')||'.'||case when r.bill>r.dur then ' 3 hr session billed as 4 hr (PS 4-hour minimum).' else '' end)
    returning id into bid;
    insert into ledger_entries(reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description)
    values ('LE-PS-'||r.aid||'-PS1', 'charge', 'debit', r.amt, r.bill, r.d::date, 'posted', bid, fid, 'PS-'||r.aid, 'FA-HJAC01',
      'at £50.00/hr'||case when r.bill>r.dur then ' (4-hour minimum)' else '' end);
  end loop;
  perform private.create_invoices_core('2026-11-30', array['fund:'||fid], null);
  perform private.create_invoices_core('2026-12-10', array['fund:'||fid], null);
end $$;
alter table bookings enable trigger t_booking_messages;
alter table bookings enable trigger sync_ins;
alter table bookings enable trigger sync_upd;
alter table ledger_entries enable trigger sync_ins;
alter table ledger_entries enable trigger sync_upd;
