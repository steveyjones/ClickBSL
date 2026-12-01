// ===== Interpreter / CSW portal (LSP) =====
async function LOAD() {
  const V = await subjectFor(['interpreter']);
  if (!V.subject) return { V, offers: [], jobs: [], avail: [], subj: null };
  const me = V.subject.id;
  const [offers, jobs, avail, meRow] = await Promise.all([
    q(sb.from('booking_offers').select('*, booking:bookings(*)').eq('interpreter_id', me).eq('status', 'sent')),
    q(sb.from('bookings').select('*').or(`interpreter_id.eq.${me},coworker_id.eq.${me}`).neq('status', 'cancelled').order('starts_at')),
    q(sb.from('availability').select('*').eq('interpreter_id', me).gte('ends_at', new Date().toISOString()).order('starts_at')),
    q(sb.from('people').select('*').eq('id', me).single()),
  ]);
  return { V, subj: meRow, offers: offers.filter(o => o.booking), jobs, avail };
}

function VIEW(D) {
  if (!D.subj) return viewAsBar(D.V, 'interpreter') + '<div class="card"><div class="empty">No interpreters on file yet.</div></div>';
  const me = D.subj, now = new Date(), t0 = today();
  const upcoming = D.jobs.filter(b => endOf(b) && endOf(b) >= now);
  const week = upcoming.filter(b => startOf(b) < addDays(t0, 8));
  const mStart = new Date(t0.getFullYear(), t0.getMonth(), 1), mEnd = new Date(t0.getFullYear(), t0.getMonth() + 1, 1);
  const monthMins = D.jobs.filter(b => startOf(b) && startOf(b) >= mStart && startOf(b) < mEnd).reduce((s, b) => s + (b.actual_minutes || b.duration_minutes || 0), 0);
  const toSheet = D.jobs.filter(b => endOf(b) && endOf(b) < now && ['confirmed', 'in_progress'].includes(b.status) && b.actual_minutes == null);
  const docs = [['NRCPD registration', me.nrcpd_expiry], ['DBS check', me.dbs_expiry], ['Insurance', me.insurance_expiry]];
  const docBad = docs.filter(([, d]) => docRag(d)[0] !== 'g').length;

  return viewAsBar(D.V, 'interpreter') + `<div class="row" style="justify-content:space-between"><div><h1>Hi ${esc(me.first_name || '')}</h1><div class="muted">${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}</div></div>
    <div class="toggle">On-demand: ${me.on_demand_online ? 'Online' : 'Offline'} <button class="sw ${me.on_demand_online ? 'on' : ''}" data-act="online" aria-label="Toggle on-demand availability"></button></div></div>
  <div class="tiles">
    ${tile('Job offers', D.offers.length, 'waiting for your answer', D.offers.length ? 'a' : '')}
    ${tile('Next 7 days', week.length, hrs(week.reduce((s, b) => s + (b.duration_minutes || 0), 0)) + ' booked')}
    ${tile('This month', hrs(monthMins), 'booked or worked')}
    ${tile('Timesheets due', toSheet.length, 'jobs to sign off', toSheet.length ? 'a' : 'g')}
    ${tile('Documents', docBad ? docBad + ' to update' : 'All valid', '', docBad ? 'r' : 'g')}
  </div>
  <div class="card"><h2>Job offers</h2>${D.offers.length ? `<table><tr><th>When</th><th>Job</th><th>Where</th><th></th></tr>
    ${D.offers.map(o => { const b = o.booking; return `<tr><td><b>${when(b)}</b><div class="muted small">${hrs(b.duration_minutes)}</div></td><td>${svc(b.service)} · ${esc(label(b.appointment_type))}<div class="muted small">${who(b)}${b.interpreters_needed > 1 ? ' · co-worked' : ''} · ${esc(b.reference)}</div></td><td>${where(b)}</td>
      <td style="white-space:nowrap;text-align:right"><button class="sm" data-act="offer" data-id="${o.id}" data-yes="1">Accept</button> <button class="sm sec" data-act="offer" data-id="${o.id}" data-yes="0">Decline</button></td></tr>`; }).join('')}</table>
    <p class="muted small">First to accept gets the job.</p>` : '<div class="empty">No offers right now.</div>'}</div>
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>My schedule</h2>${upcoming.length ? `<table><tr><th>When</th><th>Client</th><th>Where</th><th></th></tr>
      ${upcoming.map(b => `<tr><td><b>${when(b)}</b><div class="muted small">${hrs(b.duration_minutes)}</div></td><td>${esc(b.deaf_person_name || b.client_name || '')}<div class="muted small">${esc(b.organisation || '')}</div></td>
      <td>${where(b)}${b.service === 'onsite' && b.address ? `<div class="muted small">${esc(b.address)}${b.ask_for ? ' · ask for ' + esc(b.ask_for) : ''}</div>` : ''}${b.meeting_link ? `<div><a href="${esc(b.meeting_link)}" target="_blank" rel="noopener">Join link</a></div>` : ''}</td>
      <td>${b.coworker_id && b.interpreter_id === me.id && b.coworker_name ? '<div class="small muted">with ' + esc(b.coworker_name) + '</div>' : ''}${badge(b.status)}</td></tr>`).join('')}</table>` : '<div class="empty">Nothing booked yet.</div>'}</div>
    <div class="card"><h2>Timesheets</h2>${toSheet.length ? `<table><tr><th>Job</th><th>Booked</th><th>Actual minutes</th><th></th></tr>
      ${toSheet.map(b => `<tr><td><b>${when(b)}</b><div class="muted small">${esc(b.reference)}</div></td><td>${b.duration_minutes} min</td><td><input id="ts-${b.id}" type="number" min="1" max="1440" value="${b.duration_minutes}" style="width:90px"></td><td><button class="sm" data-act="timesheet" data-id="${b.id}">Submit</button></td></tr>`).join('')}</table>
      <p class="muted small">Submitting confirms you attended and the time worked (proof of attendance).</p>` : '<div class="empty">No timesheets due.</div>'}</div>
  </div>
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>Documents</h2><table>${docs.map(([k, d]) => { const [r, txt] = docRag(d); return `<tr><td><b>${k}</b></td><td><span class="b ${r}">${esc(txt)}</span></td></tr>`; }).join('')}</table>
      <p class="muted small">Send renewed documents to the ClickBSL team and they'll update these dates.</p></div>
    <div class="card"><h2>Time off</h2>
      <div class="row" style="margin-bottom:10px"><label class="small">From <input id="av-from" type="date"></label><label class="small">To <input id="av-to" type="date"></label><input id="av-note" placeholder="Note (optional)" style="flex:1;min-width:120px"><button data-act="add-off">Add</button></div>
      ${D.avail.length ? `<table>${D.avail.map(a => `<tr><td>${new Date(a.starts_at).toLocaleDateString('en-GB')} – ${new Date(new Date(a.ends_at) - 1).toLocaleDateString('en-GB')}</td><td>${a.kind === 'unavailable' ? '<span class="b r">Unavailable</span>' : '<span class="b g">Available</span>'}</td><td class="small muted">${esc(a.note || '')}</td><td><button class="sm sec" data-act="del-off" data-id="${a.id}">Remove</button></td></tr>`).join('')}</table>` : '<div class="empty">No time off booked.</div>'}</div>
  </div>`;
}

async function ACT(act, t) {
  if (act === 'online') { await q(sb.from('people').update({ on_demand_online: !S.data.subj.on_demand_online }).eq('id', S.data.subj.id)); return load(); }
  if (act === 'offer') {
    const yes = t.dataset.yes === '1';
    const { data, error } = await sb.rpc('respond_offer', { p_offer: t.dataset.id, p_accept: yes });
    if (error) { await load(); return flash(/filled|no longer/i.test(error.message) ? 'Sorry, that job has already been taken.' : error.message, true); }
    await load(); return flash(yes ? 'Job accepted. It\'s in your schedule.' : 'Offer declined.');
  }
  if (act === 'timesheet') {
    const mins = Number(root.querySelector('#ts-' + t.dataset.id).value);
    const { error } = await sb.rpc('submit_timesheet', { p_booking: t.dataset.id, p_minutes: mins });
    if (error) return flash(error.message, true);
    await load(); return flash('Timesheet submitted.');
  }
  if (act === 'add-off') {
    const f = root.querySelector('#av-from').value, to = root.querySelector('#av-to').value || f;
    if (!f) return flash('Pick a start date.', true);
    if (to < f) return flash('End date is before start date.', true);
    await q(sb.from('availability').insert({ interpreter_id: S.data.subj.id, kind: 'unavailable', starts_at: new Date(f + 'T00:00:00').toISOString(), ends_at: addDays(new Date(to + 'T00:00:00'), 1).toISOString(), note: root.querySelector('#av-note').value || null }));
    return load();
  }
  if (act === 'del-off') { await q(sb.from('availability').delete().eq('id', t.dataset.id)); return load(); }
}
