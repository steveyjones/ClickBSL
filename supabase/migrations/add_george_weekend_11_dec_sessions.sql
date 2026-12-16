-- 14 Dec 2026, Steve: add George's extra PS invoices for the weekend of 11-13 Dec (INV-02494-A..INV-02513-A, 25 sessions)
-- to this batch's existing first-half-of-December AtW drafts. Same rules as the first import: funding rate x billed hours
-- (weekend rate £60 where the award has one), late cancellations as PS charged. Numbers and lifted holds stay.
create or replace function private.rebuild_invoice_lines(p_inv uuid) returns void language plpgsql security definer set search_path to 'public' as $$
declare vr numeric; sub numeric;
begin
  select coalesce((value->>'vat_rate')::numeric, 0) into vr from app_settings where key = 'finance';
  select coalesce(sum(case when direction = 'credit' then -amount else amount end),0) into sub from ledger_entries where invoice_id = p_inv;
  update invoices set subtotal = sub, vat = round(sub * vr / 100, 2), total = sub + round(sub * vr / 100, 2),
    period_start = (select min(entry_date) from ledger_entries where invoice_id = p_inv),
    period_end = (select max(entry_date) from ledger_entries where invoice_id = p_inv),
    lines = (select jsonb_agg(jsonb_build_object('ledger_id', l.id, 'date', l.entry_date, 'reference', l.booking_reference,
               'service', b.service, 'start_time', b.start_time, 'minutes', l.minutes, 'deaf_person', coalesce(b.deaf_person_name, b.client_name),
               'amount', case when l.direction = 'credit' then -l.amount else l.amount end, 'description', l.description, 'adjustment', l.entry_type = 'adjustment',
               'support_type', b.support_type,
               'worker', coalesce(nullif(trim(coalesce(w.first_name, '') || ' ' || coalesce(w.last_name, '')), ''), nullif(trim(b.interpreter_name), '')),
               'ts_start', coalesce(t.start_time, case when t.id is null then b.start_time end),
               'ts_end', coalesce(t.end_time, case when t.id is null and b.start_time ~ '^\d{1,2}:\d{2}$' and b.duration_minutes > 0
                                                   then to_char(b.start_time::time + make_interval(mins => b.duration_minutes), 'HH24:MI') end),
               'quote', t.quote,
               'late_cancel', l.reference ~ '-LC') order by l.entry_date, b.start_time, l.reference)
             from ledger_entries l left join bookings b on b.id = l.booking_id
             left join lateral (select t.* from timesheets t where t.booking_id = l.booking_id and t.status = 'approved' and l.reference ~ '-C\d+$'
                                order by t.submitted_at nulls last, t.id offset (substring(l.reference from '-C(\d+)$')::int - 1) limit 1) t on true
             left join people w on w.id = coalesce(t.interpreter_id, b.interpreter_id)
             where l.invoice_id = p_inv)
  where id = p_inv;
end $$;
revoke all on function private.rebuild_invoice_lines(uuid) from public;
create or replace function private.strip_ps_refs(p_inv uuid) returns void language sql security definer set search_path to 'public' as $f$
  update invoices set lines = (select jsonb_agg(case when e->>'reference' like 'PS-%' then jsonb_set(e, '{reference}', to_jsonb(substr(e->>'reference', 4))) else e end order by o)
                               from jsonb_array_elements(lines) with ordinality x(e, o))
  where id = p_inv;
$f$;
revoke all on function private.strip_ps_refs(uuid) from public;

alter table bookings disable trigger t_booking_messages;
alter table bookings disable trigger sync_ins;
alter table bookings disable trigger sync_upd;
alter table ledger_entries disable trigger sync_ins;
alter table ledger_entries disable trigger sync_upd;
do $$
declare r record; bid uuid; pid uuid; invs uuid[] := '{}';
begin
  for r in select * from (values
('PS-45753578214','cancelled','onsite','2026-12-11','09:00',240,240,'123 High Street, England, BR1 1JL, United Kingdom','98c377d5-c3ae-4391-bb98-f74de23f8634','Bukky Awesu','Althea Taylor',200.0,'Imported from Positive Signs INV-02494-A. PS charged £200.00.','No-Show Consumer','LE-PS-45753578214-LC','Late cancellation (No-Show Consumer), as charged by Positive Signs','FA-Q6QY51','310d6799-8a11-4929-9e9b-1c5e4e8ec1bf'),
('PS-62634814608','completed','remote','2026-12-11','09:00',360,360,null,'e445d493-aa4a-4d98-98b8-d8f775eb9d42','Daria Dawidczyk','Laura Jane Connolly',360.0,'Imported from Positive Signs INV-02495-A. PS charged £300.00.',null,'LE-PS-62634814608-PS1','at £60.00/hr','FA-OFPTV3','15a38f1b-4e56-4743-a8c4-20fa5c588d6c'),
('PS-63601215648','completed','onsite','2026-12-11','16:00',360,360,'1 Wharf Rd, England, N1C 4BZ, United Kingdom','1ad0861a-f636-492b-b256-2827c3647690','Cesar Zarate','Khansa Mahmood',360.0,'Imported from Positive Signs INV-02496-A. PS charged £300.00.',null,'LE-PS-63601215648-PS1','at £60.00/hr','FA-M5NA7C','b677b8fa-eedb-4c15-9841-ecea75a9a773'),
('PS-64171709838','completed','remote','2026-12-11','09:00',240,240,null,'092942b1-e3c3-40ac-adf5-e8698b6f5676','Titilayo Omoloso','Sabrina Kolajo',200.0,'Imported from Positive Signs INV-02497-A. PS charged £200.00.',null,'LE-PS-64171709838-PS1','at £50.00/hr','FA-EJOHVE','c061092c-949e-485a-852e-f3d58453bfb8'),
('PS-62610395508','completed','onsite','2026-12-12','14:00',240,240,'5 Liverpool Rd, England, N1 0RR, United Kingdom','084d43a3-95b0-479b-8a0d-f79570ebe075','Burak Ozdal','Christelle O''Driscoll',240.0,'Imported from Positive Signs INV-02498-A. PS charged £240.00.',null,'LE-PS-62610395508-PS1','at £60.00/hr (weekend rate)','FA-3OVK9J','be51db06-97a9-445b-af70-7e57e1cb2308'),
('PS-45906468984','completed','onsite','2026-12-11','15:00',300,300,'Fulham Broadway, England, SW6, United Kingdom','d22430b2-13b8-4346-b81b-49a6bfd0a8d1','Tasnimul Choudhury','Althea Taylor',300.0,'Imported from Positive Signs INV-02500-A. PS charged £300.00.',null,'LE-PS-45906468984-PS1','at £60.00/hr','FA-T598RG','43df3c60-0490-44a2-b79f-322c8c36107c'),
('PS-64588312629','completed','onsite','2026-12-11','15:00',420,420,'England, W1K 7AN, United Kingdom','929d79d5-0989-48d9-8781-47b3500a7e29','Furqan Shahzad','Karla Felicianne',385.0,'Imported from Positive Signs INV-02501-A. PS charged £385.00.',null,'LE-PS-64588312629-PS1','at £55.00/hr','FA-QOEVAV','7a9a2fe2-b809-46e5-a78c-e69de0e51b03'),
('PS-64328002104','completed','onsite','2026-12-13','15:00',420,420,'England, W1K 7AN, United Kingdom','929d79d5-0989-48d9-8781-47b3500a7e29','Furqan Shahzad','Jacob Coleman',385.0,'Imported from Positive Signs INV-02501-A. PS charged £385.00.',null,'LE-PS-64328002104-PS1','at £55.00/hr','FA-QOEVAV','7a9a2fe2-b809-46e5-a78c-e69de0e51b03'),
('PS-63710398743','completed','onsite','2026-12-11','15:00',360,360,'25 Kenmore Road, England, HA3 9EN, United Kingdom','a2d266c2-3791-4a6e-a2b6-0ee48623e049','Sukhraj Singh','Christelle O''Driscoll',396.0,'Imported from Positive Signs INV-02502-A. PS charged £330.00.',null,'LE-PS-63710398743-PS1','at £66.00/hr','FA-4GJ6W9','fe6ec23a-91b8-4cff-a11c-b4878fab751e'),
('PS-63713968398','completed','onsite','2026-12-12','10:00',360,360,'25 Kenmore Road, England, HA3 9EN, United Kingdom','a2d266c2-3791-4a6e-a2b6-0ee48623e049','Sukhraj Singh','Khansa Mahmood',396.0,'Imported from Positive Signs INV-02502-A. PS charged £330.00.',null,'LE-PS-63713968398-PS1','at £66.00/hr','FA-4GJ6W9','fe6ec23a-91b8-4cff-a11c-b4878fab751e'),
('PS-63072331159','completed','remote','2026-12-11','13:00',120,120,null,'89be8ca2-ad50-41b2-83bb-ba117f140519','John Mulligan','April O''Leary',100.0,'Imported from Positive Signs INV-02503-A. PS charged £100.00.',null,'LE-PS-63072331159-PS1','at £50.00/hr','FA-O18UWO','9882862d-a267-48e9-a467-4e8428379cc8'),
('PS-45702469741','completed','remote','2026-12-11','09:00',240,240,null,'8fd15389-99be-4e3b-9951-58c400c990fa','Dace Miksite','April O''Leary',173.32,'Imported from Positive Signs INV-02504-A. PS charged £173.32.',null,'LE-PS-45702469741-PS1','at £43.33/hr','FA-1KEWRW','26f5ad8d-55d2-4cd1-ab75-ada4487dac11'),
('PS-46031999373','completed','onsite','2026-12-11','10:15',285,300,'70 Finsbury Pavement, England, EC2A 1SA, United Kingdom','36e89db3-2c42-42ca-b56e-d3c016f01922','Emebet Mulugeta Habtemariam','Tahira Khanum',300.0,'Imported from Positive Signs INV-02505-A. PS charged £238.35.',null,'LE-PS-46031999373-PS1','at £60.00/hr','FA-1XJ0ZJ','e733d62f-c02a-4aa3-9063-d7a6a1babfa7'),
('PS-64338763149','cancelled','onsite','2026-12-12','10:00',240,240,'70 Finsbury Pavement, England, EC2A 1SA, United Kingdom','36e89db3-2c42-42ca-b56e-d3c016f01922','Emebet Mulugeta Habtemariam','Tahira Khanum',200.0,'Imported from Positive Signs INV-02505-A. PS charged £200.00.','No-Show Consumer','LE-PS-64338763149-LC','Late cancellation (No-Show Consumer), as charged by Positive Signs','FA-1XJ0ZJ','e733d62f-c02a-4aa3-9063-d7a6a1babfa7'),
('PS-64174217616','completed','remote','2026-12-11','13:00',240,240,null,'e36647bb-1fde-404f-a371-6a3311e94b7b','Tayo Omoloso','Sabrina Kolajo',200.0,'Imported from Positive Signs INV-02506-A. PS charged £200.00.',null,'LE-PS-64174217616-PS1','at £50.00/hr','FA-2232XN','6d65f7a2-a0a6-457e-9339-5a7cdc9392ae'),
('PS-64236927991','completed','onsite','2026-12-12','18:15',300,300,'47-49 Stamford Hill, England, N16 5TB, United Kingdom','b75fa400-8612-41be-8ca2-9b69925936d7','Shilpa Shah','Khansa Mahmood',300.0,'Imported from Positive Signs INV-02507-A. PS charged £300.00.',null,'LE-PS-64236927991-PS1','at £60.00/hr (weekend rate)','FA-UMXAUR','f61790a4-8e31-4cf6-8c81-af222a52e802'),
('PS-64237286424','completed','onsite','2026-12-13','13:00',300,300,'47-49 Stamford Hill, England, N16 5TB, United Kingdom','b75fa400-8612-41be-8ca2-9b69925936d7','Shilpa Shah','Karla Felicianne',300.0,'Imported from Positive Signs INV-02507-A. PS charged £300.00.',null,'LE-PS-64237286424-PS1','at £60.00/hr (weekend rate)','FA-UMXAUR','f61790a4-8e31-4cf6-8c81-af222a52e802'),
('PS-63418027333','completed','remote','2026-12-11','09:00',240,240,null,'98048f35-7af0-48db-85ae-61dd8f288f7e','Lucy Goda','Michele Farmer',200.0,'Imported from Positive Signs INV-02508-A. PS charged £200.00.',null,'LE-PS-63418027333-PS1','at £50.00/hr','FA-LEM9D2','fd719b90-af73-485a-9c9d-0319c4d70c90'),
('PS-63419095759','completed','remote','2026-12-11','13:00',240,240,null,'98048f35-7af0-48db-85ae-61dd8f288f7e','Lucy Goda','Sarah Jane Etherington - ClickBSL',200.0,'Imported from Positive Signs INV-02508-A. PS charged £200.00.',null,'LE-PS-63419095759-PS1','at £50.00/hr','FA-LEM9D2','fd719b90-af73-485a-9c9d-0319c4d70c90'),
('PS-63168263104','completed','remote','2026-12-11','10:00',300,300,null,'a01e62bd-06b2-44f6-a66f-33d890a9fa74','Corina Elena Rosu','Carmen Browne',275.0,'Imported from Positive Signs INV-02509-A. PS charged £275.00.',null,'LE-PS-63168263104-PS1','at £55.00/hr','FA-TZU2R4','c56fee4c-0df7-49eb-bfdb-3cdab50841b3'),
('PS-64158455254','completed','remote','2026-12-11','09:00',480,480,null,'32cb8275-e098-44e0-8b75-219d1b8943b8','Ijeoma Mba','Abigail Yankey',440.0,'Imported from Positive Signs INV-02510-A. PS charged £440.00.',null,'LE-PS-64158455254-PS1','at £55.00/hr','FA-0UTBG7','21e2e22c-6c05-443c-9973-f19ea2071c26'),
('PS-64046383413','completed','onsite','2026-12-13','08:00',360,360,'7 Sewardstone Road, England, E4 7SB, United Kingdom','5d18643e-fe7b-4183-bbf2-ccef76b9600d','Jalice Mullings','Christelle O''Driscoll',330.0,'Imported from Positive Signs INV-02511-A. PS charged £330.00.',null,'LE-PS-64046383413-PS1','at £55.00/hr','FA-YFHVAT','0fd234b5-948c-4ef6-aa91-48f9b0780393'),
('PS-64167769143','completed','remote','2026-12-11','09:00',240,240,null,'3ba48624-6ed1-4935-b9a3-836db9a6f0e8','Jamal Ajala','Sarah Jane Etherington - ClickBSL',288.0,'Imported from Positive Signs INV-02512-A. PS charged £240.00.',null,'LE-PS-64167769143-PS1','at £72.00/hr','FA-SK0851','357bccdb-133e-4b4a-9f67-dd46554c2e57'),
('PS-64169202109','completed','remote','2026-12-11','15:00',120,120,null,'3ba48624-6ed1-4935-b9a3-836db9a6f0e8','Jamal Ajala','Laura Jane Connolly',144.0,'Imported from Positive Signs INV-02512-A. PS charged £120.00.',null,'LE-PS-64169202109-PS1','at £72.00/hr','FA-SK0851','357bccdb-133e-4b4a-9f67-dd46554c2e57'),
('PS-63081210684','completed','remote','2026-12-11','15:00',120,120,null,'ef8fc5f3-2ce9-4782-baa8-9a7edb7d89ff','Ciprian Grozav','April O''Leary',66.66,'Imported from Positive Signs INV-02513-A. PS charged £66.66.',null,'LE-PS-63081210684-PS1','at £33.33/hr','FA-W8ZOZW','78e3adcd-a20a-4080-9883-ebea69509655')  ) v(ref, st, svc, d, t, sched, bill, addr, fid, holder, interp, amt, note, creason, lref, descr, fref, inv)
  loop
    if exists (select 1 from bookings where reference = r.ref) then raise exception 'Booking % already exists', r.ref; end if;
    if not exists (select 1 from invoices where id = r.inv::uuid and status = 'draft') then raise exception 'Invoice for % is no longer a draft', r.holder; end if;
    select holder_id into pid from funding_accounts where id = r.fid::uuid;
    insert into bookings(reference, status, source, service, support_type, appointment_type, start_date, start_time, starts_at, duration_minutes,
      actual_minutes, repeats, address, funding_type, funding_id, client_id, client_name, deaf_person_name, contact_preference, interpreter_name,
      interpreters_needed, interpreter_preference, charge_total, rate_card_id, notes, cancelled_at, cancellation_reason)
    values (r.ref, r.st::booking_status, 'psim_import', r.svc::service, 'interpreter', 'other', r.d::date, r.t, (r.d||' '||r.t)::timestamp at time zone 'Europe/London',
      r.sched, r.bill, 'once', r.addr, 'atw', r.fid::uuid, pid, r.holder, r.holder, 'email', r.interp, 1, 'any', r.amt,
      '2c0909e4-4cfa-42bb-90bc-c1bcbc1c0098', r.note, case when r.st = 'cancelled' then (r.d||' '||r.t)::timestamp at time zone 'Europe/London' end, r.creason)
    returning id into bid;
    insert into ledger_entries(reference, entry_type, direction, amount, minutes, entry_date, status, booking_id, funding_id, booking_reference, funding_reference, description, invoice_id)
    values (r.lref, 'charge', 'debit', r.amt, r.bill, r.d::date, 'invoiced', bid, r.fid::uuid, r.ref, r.fref, r.descr, r.inv::uuid);
    if r.st = 'completed' then update bookings set status = 'invoiced' where id = bid; end if;
    if not r.inv::uuid = any(invs) then invs := invs || r.inv::uuid; end if;
  end loop;
  for i in 1 .. array_length(invs, 1) loop
    perform private.rebuild_invoice_lines(invs[i]);
    perform private.strip_ps_refs(invs[i]);  -- this batch's lines show references without "PS-"
  end loop;
end $$;
alter table bookings enable trigger t_booking_messages;
alter table bookings enable trigger sync_ins;
alter table bookings enable trigger sync_upd;
alter table ledger_entries enable trigger sync_ins;
alter table ledger_entries enable trigger sync_upd;
