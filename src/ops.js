// ===== Bookings & operations (Lucy / Sabrina) =====
async function LOAD() {
  const [bookings, funding, people, offers, avail] = await Promise.all([
    q(sb.from('bookings').select('*').order('starts_at', { ascending: true, nullsFirst: false }).limit(2000)),
    q(sb.from('funding_accounts').select('*').order('end_date')),
    q(sb.from('people').select('*').contains('roles', ['interpreter'])),
    q(sb.from('booking_offers').select('*')),
    q(sb.from('availability').select('*').gte('ends_at', new Date().toISOString())),
  ]);
  return { bookings, funding, interpreters: people, offers, avail };
}

const OPEN = b => !b.interpreter_id && !['cancelled', 'completed', 'timesheet_in', 'invoiced', 'paid'].includes(b.status);

function rank(b, D) {
  const s = startOf(b), e = endOf(b), out = [];
  for (const p of D.interpreters) {
    const reasons = []; let score = 0, blocked = null;
    const name = [p.first_name, p.last_name].filter(Boolean).join(' ');
    if ((p.services || []).includes(b.service)) { score += 40; reasons.push(svc(b.service)); } else reasons.push('Service not listed');
    if ((p.specialisms || []).includes(b.appointment_type)) { score += 20; reasons.push(label(b.appointment_type) + ' specialist'); }
    if (b.interpreter_preference === 'female' && p.gender !== 'female') blocked = 'Client asked for a female interpreter';
    if (b.interpreter_preference === 'male' && p.gender !== 'male') blocked = 'Client asked for a male interpreter';
    if (b.preferred_interpreter && name.toLowerCase().includes(b.preferred_interpreter.toLowerCase().split(' ')[0])) { score += 50; reasons.push('Requested by client'); }
    const nr = daysTo(p.nrcpd_expiry);
    if (nr == null || (s && pd(p.nrcpd_expiry) < s)) { score -= 30; reasons.push('NRCPD not valid on the day'); } else score += 10;
    if (s && e) {
      const clash = D.bookings.find(x => x.id !== b.id && (x.interpreter_id === p.id || x.coworker_id === p.id) && x.status !== 'cancelled' && startOf(x) && overlaps(s, e, startOf(x), endOf(x)));
      if (clash) blocked = 'Already booked (' + clash.reference + ')';
      const off = D.avail.find(a => a.interpreter_id === p.id && a.kind === 'unavailable' && overlaps(s, e, new Date(a.starts_at), new Date(a.ends_at)));
      if (off) blocked = 'Marked unavailable';
    }
    const offer = D.offers.find(o => o.booking_id === b.id && o.interpreter_id === p.id);
    out.push({ p, name, score, reasons, blocked, offer });
  }
  return out.sort((a, b2) => (!!a.blocked - !!b2.blocked) || b2.score - a.score);
}

function VIEW(D) {
  const now = new Date(), t0 = today(), t1 = addDays(t0, 1), w1 = addDays(t0, 8);
  const live = D.bookings.filter(b => b.status !== 'cancelled');
  const requests = D.bookings.filter(b => b.status === 'requested');
  const unfilled = D.bookings.filter(b => OPEN(b) && (!startOf(b) || startOf(b) >= t0)).sort((a, b) => (startOf(a) || 0) - (startOf(b) || 0));
  const urgent = unfilled.filter(b => startOf(b) && startOf(b) < w1);
  const todays = live.filter(b => startOf(b) && startOf(b) >= t0 && startOf(b) < t1);
  const alerts = D.funding.map(f => ({ f, a: fundAlert(f) })).filter(x => x.a);
  const sheets = D.bookings.filter(b => b.status === 'timesheet_in');
  const upcoming = live.filter(b => b.interpreter_id && startOf(b) && startOf(b) >= t0 && startOf(b) < addDays(t0, 15));
  if (!S.ui.sel || !unfilled.find(b => b.id === S.ui.sel)) S.ui.sel = unfilled[0]?.id || null;
  const sel = unfilled.find(b => b.id === S.ui.sel);
  S.ui.pick = S.ui.pick || {};

  let matches = '';
  if (sel) {
    const r = rank(sel, D);
    matches = `<div class="card"><div class="row" style="justify-content:space-between"><div><h2 style="margin:0">${esc(sel.reference)} · ${esc(sel.client_name || '')}</h2>
      <div class="muted small">${when(sel)} · ${hrs(sel.duration_minutes)} · ${svc(sel.service)} · ${where(sel)} · ${who(sel)}${sel.interpreters_needed > 1 ? ' · needs ' + sel.interpreters_needed : ''}</div>
      <div class="muted small">${esc(label(sel.appointment_type))}${sel.preferred_interpreter ? ' · asked for ' + esc(sel.preferred_interpreter) : ''}${sel.interpreter_preference && !['any', 'specific'].includes(sel.interpreter_preference) ? ' · ' + esc(sel.interpreter_preference) + ' interpreter' : ''}${sel.funding_type ? ' · funding: ' + esc(label(sel.funding_type)) : ''}</div></div>
      <button class="mag" data-act="send-offers" ${Object.values(S.ui.pick).some(Boolean) ? '' : 'disabled'}>Send offers</button></div>
      ${sel.notes ? `<div class="msg small">${esc(sel.notes)}</div>` : ''}
      ${r.length ? `<table style="margin-top:10px"><tr><th></th><th>Interpreter</th><th>Score</th><th>Why</th><th>Offer</th></tr>
      ${r.map(m => `<tr><td>${m.blocked || m.offer ? '' : `<input type="checkbox" data-act="pick" data-id="${m.p.id}" ${S.ui.pick[m.p.id] ? 'checked' : ''}>`}</td>
        <td><b>${esc(m.name)}</b><div class="muted small">${esc(m.p.base_postcode || '')}</div></td>
        <td>${m.blocked ? '<span class="b r">No</span>' : `<b>${m.score}</b>`}</td>
        <td class="small">${esc(m.blocked || m.reasons.join(' · '))}</td>
        <td>${m.offer ? badge(m.offer.status) : ''}</td></tr>`).join('')}</table>`
      : '<div class="empty">No interpreters on file yet. Add people with the interpreter role in Supabase.</div>'}
      <p class="muted small">Offers are recorded here and shown in the interpreter's portal. The first to accept gets the job.</p></div>`;
  }

  return `<h1>Bookings</h1><div class="muted">${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</div>
  <div class="tiles">
    ${tile('New requests', requests.length, 'waiting to be worked', requests.length ? 'a' : 'g')}
    ${tile('Unfilled next 7 days', urgent.length, unfilled.length + ' unfilled in total', urgent.length ? 'r' : 'g')}
    ${tile('Today', todays.length, todays.filter(b => !b.interpreter_id).length + ' without an interpreter')}
    ${tile('Funding alerts', alerts.length, 'low, used up or ending soon', alerts.length ? 'a' : 'g')}
    ${tile('Timesheets in', sheets.length, 'ready to approve')}
  </div>
  <div class="grid" style="grid-template-columns:minmax(320px,1fr) 2fr">
    <div class="card"><h2>Unfilled queue</h2>${unfilled.length ? `<table><tr><th>When</th><th>Client</th><th>Type</th></tr>
      ${unfilled.map(b => `<tr class="click ${b.id === S.ui.sel ? 'sel' : ''}" data-act="sel" data-id="${b.id}"><td><b>${when(b)}</b><div class="muted small">${esc(b.reference)}</div></td><td>${esc(b.client_name || '–')}<div class="muted small">${esc(b.organisation || '')}</div></td><td>${svc(b.service)}<div>${badge(b.status)}</div></td></tr>`).join('')}</table>` : '<div class="empty">Nothing unfilled. 🎉</div>'}</div>
    ${matches || '<div class="card"><div class="empty">Pick a booking from the queue to see matches.</div></div>'}
  </div>
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>Funding alerts</h2>${alerts.length ? `<table><tr><th>Holder</th><th>Used</th><th>Ends</th><th>Status</th></tr>
      ${alerts.map(({ f, a }) => `<tr><td><b>${esc(f.holder_name || f.reference)}</b><div class="muted small">${esc(f.atw_reference || f.reference)}</div></td><td style="min-width:140px"><div class="bar"><i style="width:${funded(f)}%;background:${funded(f) >= 90 ? '#d43b3b' : '#004899'}"></i></div><div class="small muted">${gbp(f.amount_remaining)} left of ${gbp(f.award_amount)}</div></td><td>${fdatey(f.end_date)}</td><td>${badge(a === 'ending' ? 'pending' : a).replace('Pending', 'Ending soon')}</td></tr>`).join('')}</table>` : '<div class="empty">No funding alerts.</div>'}</div>
    <div class="card"><h2>Timesheets in</h2>${sheets.length ? `<table><tr><th>Booking</th><th>Interpreter</th><th>Booked</th><th>Actual</th><th></th></tr>
      ${sheets.map(b => `<tr><td><b>${esc(b.reference)}</b><div class="muted small">${when(b)}</div></td><td>${esc(b.interpreter_name || '')}</td><td>${hrs(b.duration_minutes)}</td><td><b>${hrs(b.actual_minutes)}</b></td><td><button class="sm" data-act="approve" data-id="${b.id}">Approve</button></td></tr>`).join('')}</table><p class="muted small">Approving adds the charge and the interpreter payout to the ledger and takes the charge off the client's funding.</p>` : '<div class="empty">No timesheets waiting.</div>'}</div>
  </div>
  <div class="card" style="margin-top:16px"><h2>Confirmed, next 14 days</h2>${upcoming.length ? `<table><tr><th>When</th><th>Client</th><th>Interpreter</th><th>Type</th><th>Where</th><th>Status</th></tr>
    ${upcoming.map(b => `<tr><td><b>${when(b)}</b><div class="muted small">${esc(b.reference)}</div></td><td>${esc(b.client_name || '')}</td><td>${esc(b.interpreter_name || '')}${b.coworker_name ? '<div class="muted small">+ ' + esc(b.coworker_name) + '</div>' : ''}</td><td>${svc(b.service)}</td><td>${where(b)}</td><td>${badge(b.status)}</td></tr>`).join('')}</table>` : '<div class="empty">Nothing confirmed in the next 14 days.</div>'}</div>  <div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Interpreters &amp; CSWs</h2><button class="sm" data-act="team-new">${S.ui.teamNew ? 'Close' : 'Add interpreter'}</button></div>
    ${S.ui.teamNew ? `<div class="grid g3" style="margin:14px 0">
      <input id="tn-first" placeholder="First name"><input id="tn-last" placeholder="Last name"><input id="tn-email" type="email" placeholder="Email (used to sign in)">
      <input id="tn-phone" placeholder="Mobile"><select id="tn-gender"><option value="">Gender (optional)</option><option value="female">Female</option><option value="male">Male</option></select><input id="tn-postcode" placeholder="Base postcode">
      <input id="tn-radius" type="number" placeholder="Travel radius (miles)"><input id="tn-nrcpd" placeholder="NRCPD number"><label class="small">NRCPD expiry <input id="tn-nrcpd-exp" type="date"></label>
      <label class="small">DBS expiry <input id="tn-dbs" type="date"></label><label class="small">Insurance expiry <input id="tn-ins" type="date"></label>
      <div class="small"><b>Services</b><br>${['onsite', 'remote', 'on_demand'].map(v => `<label style="margin-right:10px"><input type="checkbox" class="tn-svc" value="${v}" checked> ${svc(v)}</label>`).join('')}</div>
      <div class="small" style="grid-column:span 2"><b>Specialisms</b><br>${['medical', 'work', 'education', 'legal', 'social_care', 'other'].map(v => `<label style="margin-right:10px"><input type="checkbox" class="tn-spec" value="${v}"> ${label(v)}</label>`).join('')}</div>
      <div><button data-act="team-save">Save interpreter</button></div></div>` : ''}
    ${D.interpreters.length ? `<table><tr><th>Name</th><th>Services</th><th>NRCPD</th><th>DBS</th><th>Insurance</th><th>On demand</th></tr>
      ${D.interpreters.map(p => { const c = d => { const [r, t] = docRag(d); return `<span class="b ${r}">${esc(t)}</span>`; }; return `<tr><td><b>${esc([p.first_name, p.last_name].filter(Boolean).join(' '))}</b><div class="muted small">${esc(p.email || '')}${p.base_postcode ? ' · ' + esc(p.base_postcode) : ''}</div></td><td class="small">${(p.services || []).map(svc).join(', ')}</td><td>${c(p.nrcpd_expiry)}</td><td>${c(p.dbs_expiry)}</td><td>${c(p.insurance_expiry)}</td><td>${p.on_demand_online ? '<span class="b g">Online</span>' : '<span class="b">Offline</span>'}</td></tr>`; }).join('')}</table>` : '<div class="empty">No interpreters yet. Add the first one above.</div>'}
    <p class="muted small">Interpreters sign in to their portal with the email saved here.</p></div>`;
}

async function ACT(act, t) {
  if (act === 'team-new') { S.ui.teamNew = !S.ui.teamNew; return draw(); }
  if (act === 'team-save') {
    const v = id => root.querySelector('#' + id)?.value.trim() || null;
    const email = (v('tn-email') || '').toLowerCase();
    if (!v('tn-first') || !/^\S+@\S+\.\S+$/.test(email)) return flash('First name and a valid email are needed.', true);
    const row = { roles: ['interpreter'], first_name: v('tn-first'), last_name: v('tn-last'), email, phone: v('tn-phone'), gender: v('tn-gender'),
      base_postcode: v('tn-postcode') ? v('tn-postcode').toUpperCase() : null, travel_radius_miles: v('tn-radius') ? Number(v('tn-radius')) : null,
      nrcpd_number: v('tn-nrcpd'), nrcpd_expiry: v('tn-nrcpd-exp'), dbs_expiry: v('tn-dbs'), insurance_expiry: v('tn-ins'),
      services: [...root.querySelectorAll('.tn-svc:checked')].map(x => x.value), specialisms: [...root.querySelectorAll('.tn-spec:checked')].map(x => x.value) };
    const { data: existing } = await sb.from('people').select('id, roles').ilike('email', email).maybeSingle();
    if (existing) { await q(sb.from('people').update({ ...row, roles: [...new Set([...(existing.roles || []), 'interpreter'])] }).eq('id', existing.id)); }
    else await q(sb.from('people').insert(row));
    S.ui.teamNew = false; await load(); return flash('Interpreter saved. They can now sign in to the interpreter portal.');
  }
  if (act === 'approve') {
    const { error } = await sb.rpc('approve_timesheet', { p_booking: t.dataset.id });
    if (error) return flash(error.message, true);
    await load(); return flash('Timesheet approved. Charge and payout added to the ledger.');
  }
  if (act === 'sel') { S.ui.sel = t.dataset.id; S.ui.pick = {}; return draw(); }
  if (act === 'pick') { S.ui.pick[t.dataset.id] = t.checked; return draw(); }
  if (act === 'send-offers') {
    const ids = Object.keys(S.ui.pick).filter(k => S.ui.pick[k]);
    if (!ids.length) return;
    const b = S.data.bookings.find(x => x.id === S.ui.sel);
    const scores = Object.fromEntries(rank(b, S.data).map(m => [m.p.id, m]));
    await q(sb.from('booking_offers').insert(ids.map(id => ({ booking_id: b.id, interpreter_id: id, score: scores[id]?.score, reasons: scores[id]?.reasons, expires_at: startOf(b)?.toISOString() || null }))));
    if (b.status === 'requested' || b.status === 'unfilled') await q(sb.from('bookings').update({ status: 'offered' }).eq('id', b.id));
    S.ui.pick = {};
    await load();
    return flash(`Offer sent to ${ids.length} interpreter${ids.length > 1 ? 's' : ''}.`);
  }
}
