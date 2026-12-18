-- Access to Work card, from Sabrina's answers (email 18 Dec 2026), approved by Steve 18 Dec:
--   * out of hours = before 8am or after 5pm (day_end 17:00, was 18:00)
--   * late cancellations with 0-7 days' notice are charged in full (168 hours, 100%)
-- Edits the card's only version (effective 1 Jan 2027) in place: no booking had been priced or locked on it yet.
update rate_card_versions
   set prices = prices || jsonb_build_object('day_end', '17:00', 'late_cancel_hours', 168, 'late_cancel_share', 1),
       note = coalesce(note, '') || ' · 18 Dec 2026: out of hours after 5pm; late cancels within 7 days charged 100% (Sabrina, approved by Steve)'
 where id = '083f9455-32b3-48e6-a131-2f9e9dde3e47';
