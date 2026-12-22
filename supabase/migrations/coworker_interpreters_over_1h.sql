-- Steve, 18 Dec 2026: two interpreters (co-worked) for interpreter sessions over 1 hour.
-- CSWs and electronic note-takers work on their own, however long the session.
-- Used by create_booking (app) and org_create_booking (organisation dashboard); the website form (signup-intake) uses the same rule.
create or replace function private.people_needed(dur int, st support_type) returns int
language sql immutable as $$ select case when dur > 60 and st = 'interpreter' then 2 else 1 end $$;
