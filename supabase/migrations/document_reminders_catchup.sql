-- Document reminders: say the real days left, and don't lose reminders that test mode held (16 Dec 2026).
-- * Someone who misses steps (e.g. added, or going live, with 1 day left) still gets ONE reminder, the nearest step,
--   but it now says the real time left ("expires tomorrow") instead of the step ("in 7 days").
--   detail.days = days left (negative once expired), detail.step = the step it stands for.
-- * A reminder held by test mode used to count as done, so after going live that step was never sent.
--   In live mode, the daily run now sends a held reminder for the current step again, with today's wording.

create or replace function private.plan_document_reminders() returns int
language plpgsql security definer set search_path to 'public' as $$
declare cfg jsonb := coalesce((select value from app_settings where key = 'messages'), '{}');
        live boolean := coalesce(cfg->>'mode', 'test') = 'live';
        steps int[]; d record; step int; n int := 0; nine timestamptz;
begin
  if coalesce(cfg->>'mode', 'test') = 'off' then return 0; end if;
  select array_agg(x::int order by x::int) into steps from jsonb_array_elements_text(coalesce(cfg->'document_reminder_days', '[60,30,7,0]')) x;
  if steps is null then return 0; end if;
  nine := greatest(now(), (current_date + time '09:00') at time zone 'Europe/London');
  for d in
    select p.id, trim(concat_ws(' ', p.first_name, p.last_name)) as name, p.email, p.phone, x.doc, x.expiry, x.expiry - current_date as days_left
      from people p
      cross join lateral (values ('nrcpd', p.nrcpd_expiry), ('dbs', p.dbs_expiry), ('insurance', p.insurance_expiry)) x(doc, expiry)
     where 'interpreter' = any(p.roles)
       and x.expiry is not null
       and x.expiry between current_date - 1 and current_date + steps[array_length(steps, 1)]
       and coalesce(p.email, p.phone) is not null
  loop
    -- only the nearest step reached (20 days left -> the 30-day one), never a batch of missed ones
    select min(s) into step from unnest(steps) s where s >= greatest(d.days_left, 0);
    continue when step is null;
    insert into messages (booking_id, person_id, role, kind, to_name, to_email, to_phone, send_at, detail, dedupe_key)
    values (null, d.id, 'interpreter', 'document', d.name, d.email, d.phone, nine,
            jsonb_build_object('doc', d.doc, 'expiry', d.expiry, 'days', d.days_left, 'step', step),
            'doc:' || d.id || ':' || d.doc || ':' || d.expiry || ':' || step)
    on conflict (dedupe_key) do update
       set status = 'scheduled', send_at = excluded.send_at, detail = excluded.detail, error = null,
           to_name = excluded.to_name, to_email = excluded.to_email, to_phone = excluded.to_phone
     where messages.status = 'held' and live;
    if found then n := n + 1; end if;
  end loop;
  update messages m set status = 'cancelled', error = 'Document renewed'
    from people p
   where m.kind = 'document' and m.status in ('scheduled', 'held') and p.id = m.person_id
     and (case m.detail->>'doc' when 'nrcpd' then p.nrcpd_expiry when 'dbs' then p.dbs_expiry else p.insurance_expiry end) is distinct from (m.detail->>'expiry')::date;
  return n;
end $$;
