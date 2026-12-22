-- Team notes on a booking: staff only, with who wrote them and when. Kept in booking_log (see staff_cancel_swap.sql), so
-- clients and interpreters can't read them. bookings.notes is different: the client and interpreter do see that.
create or replace function public.staff_add_note(p_booking uuid, p_note text)
returns uuid language plpgsql security definer set search_path to 'public' as $$
declare m people; nid uuid; t text := btrim(coalesce(p_note, ''), E' \n\r\t');
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  if t = '' then raise exception 'Type a note first'; end if;
  if length(t) > 2000 then raise exception 'That note is too long (2,000 characters at most)'; end if;
  if not exists (select 1 from bookings where id = p_booking) then raise exception 'booking not found'; end if;
  select * into m from private.me();
  insert into booking_log (booking_id, by_id, by_name, action, note)
  values (p_booking, m.id, nullif(trim(concat_ws(' ', m.first_name, m.last_name)), ''), 'note', t) returning id into nid;
  return nid;
end $$;

-- Only the person who wrote a note can delete it. The rest of a booking's history can't be deleted.
create or replace function public.staff_delete_note(p_id uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
begin
  if not private.is_staff() then raise exception 'Only the bookings team can do this'; end if;
  delete from booking_log where id = p_id and action = 'note' and by_id = (private.me()).id;
  if not found then raise exception 'You can only delete notes you wrote'; end if;
end $$;

create index if not exists booking_log_notes on public.booking_log (at desc) where note is not null;
revoke all on function public.staff_add_note(uuid, text), public.staff_delete_note(uuid) from public, anon;
grant execute on function public.staff_add_note(uuid, text), public.staff_delete_note(uuid) to authenticated;
notify pgrst, 'reload schema';
