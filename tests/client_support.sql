-- Help & support and feedback checks. Run in the SQL editor: everything rolls back (the block ends by raising with the results).
-- Expected: client can rate a past booking (once, editable) but not a future one or someone else's; message needs text or video;
-- a live call waits, staff online shows to clients, first staff to answer gets it, a second answer is refused; clients can't use staff functions.
do $$
declare st uuid := gen_random_uuid(); cl uuid := gen_random_uuid(); ot uuid := gen_random_uuid(); cid uuid; oid uuid; past uuid; fut uuid; other uuid; r text := ''; id1 uuid; id2 uuid; call uuid;
begin
  perform set_config('app.bypass_people_guard','on',true);
  insert into people (roles, first_name, email, auth_user_id) values ('{ops}','TestOps','t-ops@example.invalid', st);
  insert into people (roles, first_name, email, auth_user_id) values ('{client}','TestClient','t-cl@example.invalid', cl) returning id into cid;
  insert into people (roles, first_name, email, auth_user_id) values ('{client}','TestOther','t-ot@example.invalid', ot) returning id into oid;
  insert into bookings (reference, status, service, start_date, start_time, starts_at, duration_minutes, client_id) values ('T-SUP-1','completed','remote', current_date - 2, '10:00', now() - interval '2 days', 60, cid) returning id into past;
  insert into bookings (reference, status, service, start_date, start_time, starts_at, duration_minutes, client_id) values ('T-SUP-2','confirmed','remote', current_date + 5, '10:00', now() + interval '5 days', 60, cid) returning id into fut;
  insert into bookings (reference, status, service, start_date, start_time, starts_at, duration_minutes, client_id) values ('T-SUP-3','completed','remote', current_date - 2, '10:00', now() - interval '2 days', 60, oid) returning id into other;

  perform set_config('request.jwt.claims', json_build_object('sub', cl, 'role','authenticated','aal','aal1')::text, true);
  id1 := submit_support_request(jsonb_build_object('kind','feedback','booking_id',past,'rating',4,'message','Great'));
  id2 := submit_support_request(jsonb_build_object('kind','feedback','booking_id',past,'rating',5,'message','Even better'));
  r := r || 'feedback edit keeps one row: ' || (id1 = id2)::text || ', rating ' || (select rating from support_requests where id = id1) || E'\n';
  begin perform submit_support_request(jsonb_build_object('kind','feedback','booking_id',fut,'rating',3)); r := r || 'FAIL future feedback allowed' || E'\n';
  exception when others then r := r || 'ok future: ' || sqlerrm || E'\n'; end;
  begin perform submit_support_request(jsonb_build_object('kind','feedback','booking_id',other,'rating',3)); r := r || 'FAIL other''s booking allowed' || E'\n';
  exception when others then r := r || 'ok other''s booking: ' || sqlerrm || E'\n'; end;
  begin perform submit_support_request(jsonb_build_object('kind','message','topic','tech')); r := r || 'FAIL empty message allowed' || E'\n';
  exception when others then r := r || 'ok empty message: ' || sqlerrm || E'\n'; end;
  begin perform submit_support_request(jsonb_build_object('kind','message','video_path', ot::text || '/x.webm')); r := r || 'FAIL someone else''s video allowed' || E'\n';
  exception when others then r := r || 'ok video owner: ' || sqlerrm || E'\n'; end;
  perform submit_support_request(jsonb_build_object('kind','message','topic','funding','message','Help with AtW','reply_by','whatsapp'));
  begin perform support_set_online(true, null); r := r || 'FAIL client went online as staff' || E'\n';
  exception when others then r := r || 'ok client not staff: ' || sqlerrm || E'\n'; end;

  perform set_config('request.jwt.claims', json_build_object('sub', st, 'role','authenticated','aal','aal2')::text, true);
  perform support_set_online(true, array['tech']);
  perform set_config('request.jwt.claims', json_build_object('sub', cl, 'role','authenticated','aal','aal1')::text, true);
  r := r || 'client sees online: ' || support_online()::text || E'\n';
  call := submit_support_request(jsonb_build_object('kind','live_call','topic','tech'));
  r := r || 'call status: ' || (select status from support_requests where id = call) || E'\n';
  begin perform support_answer(call); r := r || 'FAIL client answered' || E'\n';
  exception when others then r := r || 'ok client can''t answer: ' || sqlerrm || E'\n'; end;
  perform set_config('request.jwt.claims', json_build_object('sub', st, 'role','authenticated','aal','aal2')::text, true);
  r := r || 'answer: ' || support_answer(call) || E'\n';
  begin perform support_answer(call); r := r || 'FAIL answered twice' || E'\n';
  exception when others then r := r || 'ok second answer: ' || sqlerrm || E'\n'; end;
  perform support_update(call, 'closed', 'Helped with sign-in');
  r := r || 'closed: ' || (select status || ' / ' || staff_note from support_requests where id = call) || E'\n';
  raise exception E'RESULTS (rolled back)\n%', r;
end $$;
