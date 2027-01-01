// ===== Organisation portal (employers, NHS, schools, councils, charities) =====
async function LOAD() {
  const staff = isStaff();
  let orgs = [], orgId = S.me.organisation_id;
  if (staff) {
    orgs = await q(sb.from('organisations').select('*').order('name'));
    orgId = (orgs.find(o => o.id === S.ui.org) || orgs[0] || {}).id || null;
  }
  if (!orgId) return { staff, orgs, org: null };
  if (!staff && !S.me.org_admin) return { staff, orgs, org: null, notAdmin: true };
  const [orgRows, bookings, team, funding] = await Promise.all([
    q(sb.from('organisations').select('*').eq('id', orgId)),
    q(sb.from('my_bookings').select('*').eq('organisation_id', orgId).order('starts_at', { ascending: false })),
    q(sb.from('people').select('id,first_name,last_name,email,phone,roles,org_admin').eq('organisation_id', orgId).order('first_name')),
    q(sb.from('funding_accounts').select('*').eq('organisation_id', orgId).order('end_date', { ascending: false })),
  ]);
  const series = bookings.some(b => b.series_id) ? await sb.from('booking_series').select('*').in('id', [...new Set(bookings.map(b => b.series_id).filter(Boolean))]).then(r => r.data || [], () => []) : [];
  const [invoices, info] = await Promise.all([
    q(sb.from('invoices').select('*').eq('organisation_id', orgId).in('status', ['sent', 'part_paid', 'paid']).order('issue_date', { ascending: false }).limit(60)),
    sb.rpc('invoice_pay_info').then(r => r.data || {}),
  ]);
  const support = await supportData(staff ? null : S.me.id);
  return { V: { viewAs: staff }, staff, orgs, org: orgRows[0], bookings, team, funding, invoices, info, series, support };
}

const ORG_TABS = [['bookings', 'Bookings'], ['book', 'Book support'], ['team', 'Team'], ['spend', 'Spend & invoices'], ['help', 'Help & support']];

function VIEW(D) {
  const staffBar = D.staff ? `<div class="msg" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;background:#fde0ef"><b>Staff view</b> Organisation
      <select data-change="org">${D.orgs.map(o => `<option value="${o.id}" ${D.org && o.id === D.org.id ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select>
      <span class="small">Read-only: this is what the organisation's bookers see, except the Dashboards list on the left, which only staff see.</span></div>` : '';
  if (D.notAdmin) return '<div class="card"><div class="empty">Your account isn\'t set up to manage bookings for your organisation. Ask your organisation\'s main contact or the ClickBSL team.</div></div>';
  if (!D.org) return staffBar + '<div class="card"><div class="empty">No organisations on file yet.</div></div>';
  const tab = S.ui.tab || 'bookings';
  const now = new Date(), t0 = today(), mStart = new Date(t0.getFullYear(), t0.getMonth(), 1);
  const live = D.bookings.filter(b => b.status !== 'cancelled');
  const up = live.filter(b => !endOf(b) || endOf(b) >= now);
  const needs = up.filter(b => ['requested', 'offered', 'unfilled'].includes(b.status));
  const charged = D.bookings.filter(b => b.status !== 'cancelled' || Number(b.charge_total) > 0);
  const monthSpend = charged.filter(b => startOf(b) && startOf(b) >= mStart && startOf(b) < now).reduce((s, b) => s + Number(b.charge_total || 0), 0);
  const ytdSpend = charged.reduce((s, b) => s + Number(b.charge_total || 0), 0);
  const f = D.funding.find(x => ['active', 'low'].includes(x.status));

  const head = `<div class="row" style="justify-content:space-between"><div><h1>${esc(D.org.name)}</h1>
      <div class="muted">${D.org.contract_reference ? 'Contract ' + esc(D.org.contract_reference) + ' · ' : ''}Default PO ${esc(D.org.default_po || 'not set')} · Invoices to ${esc(D.org.invoice_email || 'not set')}</div></div>
      <button class="mag" data-act="tab" data-tab="book">Book support</button></div>
    <div class="tiles">
      ${tile('Upcoming bookings', up.length, needs.length ? needs.length + ' still being arranged' : 'all confirmed', needs.length ? 'a' : 'g')}
      ${tile('Spend this month', gbp(monthSpend), 'completed and invoiced work')}
      ${tile('Spend to date', gbp(ytdSpend), D.team.length + ' people in your team')}
      ${tile('Contract remaining', f ? gbp(f.amount_remaining) : '–', f ? funded(f) + '% used · ends ' + fdatey(f.end_date) + (Number(f.amount_reserved || 0) ? ' · ' + gbp(f.amount_reserved) + ' held for booked sessions' : '') : 'no contract budget on file', f ? (fundAlert(f) === 'overbooked' ? 'r' : fundAlert(f) ? 'a' : 'g') : '')}
    </div>
    <div class="seg mainnav" style="margin-bottom:16px">${ORG_TABS.map(([k, l]) => `<button class="${tab === k ? 'on' : ''}" data-act="tab" data-tab="${k}">${l}</button>`).join('')}</div>`;

  return staffBar + head + (tab === 'book' ? bookView(D) : tab === 'team' ? teamView(D) : tab === 'spend' ? spendView(D) : tab === 'help' ? supportCard(D.support) : bookingsView(D, up));
}

function bookingsView(D, up) {
  const C = S.ui.cancel, now = new Date();
  const filter = S.ui.who || '';
  const pick = list => filter ? list.filter(b => b.client_id === filter) : list;
  const past = D.bookings.filter(b => !up.includes(b));
  const sOf = b => (D.series || []).find(s => s.id === b.series_id);
  const laterCount = b => D.bookings.filter(x => x.series_id === b.series_id && (x.series_index || 0) >= (b.series_index || 0) && !['cancelled', 'in_progress', 'completed', 'timesheet_in', 'invoiced', 'paid'].includes(x.status)).length;
  const row = (b, canCancel) => `<tr><td><b>${when(b)}</b><div class="muted small">${hrs(b.duration_minutes)} · ${esc(b.reference)}</div>${b.series_id ? `<div>${seriesTag(b, sOf(b))}</div>` : ''}</td>
    <td><b>${esc(b.deaf_person_name || b.client_name || '–')}</b></td>
    <td>${svc(b.service)} · ${who(b)}<div class="muted small">${where(b)}</div></td>
    <td>${b.interpreter_name ? esc(b.interpreter_name) : '<span class="muted">Being arranged</span>'}</td>
    <td>${esc(b.po_number || '–')}</td>
    <td>${b.status === 'cancelled' ? (Number(b.charge_total) > 0 ? gbp(b.charge_total) + '<div class="muted small">late cancellation</div>' : '<span class="muted">No charge</span>') : b.charge_total ? gbp(b.charge_total) : '<span class="muted">–</span>'}</td>
    <td>${badge(b.status)}</td>
    <td style="text-align:right;white-space:nowrap">${canCancel && amendable(b) ? `<button class="sm" data-act="am-open" data-id="${b.id}">Change</button> ` : ''}${canCancel && !['completed', 'timesheet_in', 'invoiced', 'paid'].includes(b.status) ? `<button class="sm sec" data-act="cancel" data-id="${b.id}">Cancel</button>` : ''}</td></tr>
    ${canCancel && S.ui.amend && S.ui.amend.id === b.id ? amendForm(b, 8) : ''}
    ${C === b.id ? `<tr><td colspan="8"><div class="msg">${startOf(b) && startOf(b) - now < 48 * 36e5 ? '<b>This booking is within 48 hours. If an interpreter is already booked, a late-cancellation charge applies.</b><br>' : ''}
      <div class="row"><input id="cx-reason" placeholder="Reason (optional)" style="flex:1;min-width:200px"><button class="sm mag" data-act="confirm-cancel" data-id="${b.id}">${b.series_id ? 'Cancel just this session' : 'Yes, cancel booking'}</button>${b.series_id && laterCount(b) > 1 ? `<button class="sm mag" data-act="confirm-cancel-series" data-id="${b.id}">Cancel this and the ${laterCount(b) - 1} after it</button>` : ''}<button class="sm sec" data-act="keep">Keep it</button></div>
      ${b.series_id ? `<div class="muted small" style="margin-top:6px">This is part of a repeating booking (${esc((REPEAT_LABEL[b.repeats] || '').toLowerCase())}, ${esc(seriesUntil(sOf(b)))}). Cancelling this and the later sessions stops the repeats.</div>` : ''}</div></td></tr>` : ''}`;
  const table = (list, canCancel) => list.length ? `<table><tr><th>When</th><th>For</th><th>Support</th><th>Interpreter</th><th>PO</th><th>Cost</th><th>Status</th><th></th></tr>${list.map(b => row(b, canCancel)).join('')}</table>` : '<div class="empty">Nothing here.</div>';
  return `<div class="row" style="margin-bottom:12px"><span class="muted">Show bookings for</span>
      <select data-change="who"><option value="">Everyone</option>${D.team.map(p => `<option value="${p.id}" ${filter === p.id ? 'selected' : ''}>${esc(fullName(p))}</option>`).join('')}</select></div>
    <div class="card"><h2>Upcoming</h2>${table(pick(up).slice().reverse(), true)}</div>
    <div class="card" style="margin-top:16px"><h2>Past and cancelled</h2>${table(pick(past).slice(0, 40), false)}</div>`;
}

function bookView(D) {
  const F = S.ui.form || (S.ui.form = { service: 'onsite' });
  const deaf = D.team.filter(p => (p.roles || []).includes('client'));
  const tmr = addDays(today(), 1).toISOString().slice(0, 10);
  return `<div class="card" style="max-width:820px"><h2>Book an interpreter, CSW or note-taker</h2>
    <div class="grid" style="grid-template-columns:1fr 1fr">
      <label>Who is it for?<br><select id="f-client" style="width:100%">${deaf.map(p => `<option value="${p.id}">${esc(fullName(p))}</option>`).join('')}<option value="">Someone not in the list…</option></select></label>
      <label>Name (if not in the list)<br><input id="f-name" style="width:100%" placeholder="Deaf person's name"></label>
      <label>Support<br><select id="f-support" style="width:100%">${SUPPORT.map(([v, l]) => `<option value="${v}">${l === 'CSW' ? 'Communication Support Worker (CSW)' : l}</option>`).join('')}</select></label>
      <label>What kind of booking?<br><select id="f-purpose" style="width:100%"><option value="">Choose…</option>${APPTS.map(t => `<optgroup label="${label(t)}">${PURPOSES[t].map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</optgroup>`).join('')}</select></label>
      <label style="grid-column:1/-1">In a sentence, what is it about?<br><input id="f-summary" maxlength="200" style="width:100%" placeholder="e.g. Team meeting about the new rota"></label>
      <label>How<br><div class="seg"><button class="${F.service === 'onsite' ? 'on' : ''}" data-act="svc" data-svc="onsite">In person</button><button class="${F.service === 'remote' ? 'on' : ''}" data-act="svc" data-svc="remote">Remote video</button></div></label>
      <label>Interpreters needed<br><select id="f-count" style="width:100%"><option value="1">1</option><option value="2">2 (long or complex sessions)</option></select></label>
      <label>Date<br><input id="f-date" type="date" min="${tmr}" value="${tmr}" style="width:100%"></label>
      <label>Start time<br><input id="f-time" type="time" value="10:00" style="width:100%"></label>
      <label>Length<br><select id="f-dur" style="width:100%">${[60, 90, 120, 180, 240, 360, 420].map(m => `<option value="${m}">${hrs(m)}</option>`).join('')}</select></label>
      <label>Purchase order<br><input id="f-po" style="width:100%" value="${esc(D.org.default_po || '')}"></label>
      <label>Repeats<br><select id="f-rpt" style="width:100%"><option value="once">Just this once</option><option value="weekly">Every week</option><option value="fortnightly">Every two weeks</option><option value="monthly">Every month</option></select></label>
      <label>If it repeats: how many sessions, or the last date<br><span class="row" style="gap:6px;flex-wrap:nowrap"><input id="f-rcount" type="number" min="2" max="104" placeholder="e.g. 6" style="width:90px"><span class="muted small">or</span><input id="f-runtil" type="date" min="${tmr}" style="flex:1"></span><span class="muted small">Leave both empty to keep it going until you cancel.</span></label>
      ${F.service === 'onsite'
        ? `<label>Address<br><input id="f-addr" style="width:100%" placeholder="Building and street"></label><label>Town and postcode<br><input id="f-town" style="width:100%" placeholder="e.g. Exeter EX1 1AA"></label>`
        : `<label>Platform<br><select id="f-plat" style="width:100%"><option value="teams">Microsoft Teams</option><option value="zoom">Zoom</option><option value="google_meet">Google Meet</option><option value="clickbsl_video">ClickBSL video</option></select></label><label>Meeting link (if you have it)<br><input id="f-link" style="width:100%" placeholder="https://"></label>`}
    </div>
    <label style="display:block;margin-top:12px">Anything the interpreter should know<br><textarea id="f-notes" placeholder="Subject matter, who will be there, who to ask for on arrival…"></textarea></label>
    <div class="row" style="margin-top:14px"><button class="mag" data-act="submit-booking" ${D.staff ? 'disabled' : ''}>Send booking request</button><span class="muted small">Invoices go to ${esc(D.org.invoice_email || 'your accounts contact')}. We'll confirm the interpreter by email.</span></div></div>`;
}

function teamView(D) {
  const counts = {};
  D.bookings.filter(b => b.status !== 'cancelled' && (!endOf(b) || endOf(b) >= new Date())).forEach(b => { counts[b.client_id] = (counts[b.client_id] || 0) + 1; });
  return `<div class="grid" style="grid-template-columns:2fr 1fr">
    <div class="card"><h2>Your team</h2><table><tr><th>Name</th><th>Email</th><th>Role</th><th>Upcoming</th><th></th></tr>
      ${D.team.map(p => `<tr><td><b>${esc(fullName(p))}</b></td><td>${esc(p.email || '–')}</td><td>${p.org_admin ? '<span class="b bl">Books support</span>' : '<span class="b">Deaf team member</span>'}</td><td>${counts[p.id] || 0}</td>
        <td style="text-align:right">${(p.roles || []).includes('client') ? `<button class="sm sec" data-act="book-for" data-id="${p.id}">Book</button>` : ''}</td></tr>`).join('')}</table></div>
    <div class="card"><h2>Add someone</h2><p class="muted small">Add a Deaf colleague you book support for, or another person who books for your organisation.</p>
      <input id="m-first" placeholder="First name" style="width:100%;margin-bottom:8px"><input id="m-last" placeholder="Last name" style="width:100%;margin-bottom:8px">
      <input id="m-email" placeholder="Email (optional)" style="width:100%;margin-bottom:8px"><input id="m-phone" placeholder="Mobile (optional)" style="width:100%;margin-bottom:8px">
      <label class="small" style="display:block;margin-bottom:10px"><input type="checkbox" id="m-booker"> They can book support for the organisation</label>
      <button data-act="add-member" ${D.staff ? 'disabled' : ''}>Add to team</button></div></div>`;
}

function spendView(D) {
  const live = D.bookings.filter(b => Number(b.charge_total) > 0);
  const months = {}, people = {};
  live.forEach(b => {
    const s = startOf(b); if (!s) return;
    const k = s.toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
    months[k] = (months[k] || 0) + Number(b.charge_total);
    const n = b.deaf_person_name || b.client_name || 'Other';
    people[n] = (people[n] || 0) + Number(b.charge_total);
  });
  const maxP = Math.max(1, ...Object.values(people));
  const inv = D.bookings.filter(b => ['completed', 'timesheet_in', 'invoiced', 'paid'].includes(b.status));
  return `<div class="grid g2">
    <div class="card"><h2>Spend by person</h2>${Object.keys(people).length ? Object.entries(people).sort((a, b) => b[1] - a[1]).map(([n, v]) => `<div class="hbar"><span>${esc(n)}</span><div class="bar"><i style="width:${Math.round(100 * v / maxP)}%"></i></div><b>${gbp(v)}</b></div>`).join('') : '<div class="empty">No charges yet.</div>'}</div>
    <div class="card"><h2>Spend by month</h2>${Object.keys(months).length ? `<table><tr><th>Month</th><th style="text-align:right">Spend</th></tr>${Object.entries(months).map(([m, v]) => `<tr><td>${m}</td><td style="text-align:right">${gbp(v)}</td></tr>`).join('')}</table>` : '<div class="empty">No charges yet.</div>'}</div>
  </div>
  ${invoicesCard(D.invoices || [], D.info)}
  <div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Completed work</h2>${inv.length ? '<button class="sm sec" data-act="spend-csv">Download CSV</button>' : ''}</div>${inv.length ? `<table style="margin-top:8px"><tr><th>Date</th><th>Reference</th><th>For</th><th>PO</th><th>Amount</th><th>Status</th></tr>
    ${inv.map(b => `<tr><td>${fdatey(b.start_date)}</td><td>${esc(b.reference)}</td><td>${esc(b.deaf_person_name || b.client_name || '–')}</td><td>${esc(b.po_number || '–')}</td><td>${gbp(b.charge_total)}</td><td>${badge(b.status === 'completed' || b.status === 'timesheet_in' ? 'pending' : b.status)}</td></tr>`).join('')}</table>
    <p class="muted small" style="margin-top:10px">Amounts are before VAT. Completed sessions are invoiced monthly.</p>` : '<div class="empty">No completed work yet.</div>'}</div>`;
}

async function ACT(act, t) {
  if (await amendAct(act, t)) return;
  if (act === 'inv-view') { const i = S.data.invoices.find(x => x.id === t.dataset.id); if (i) printDoc('Invoice ' + (i.invoice_number || ''), invoiceDoc(i, S.data.info)); return; }
  if (act === 'spend-csv') {
    const rows = [['Date', 'Reference', 'For', 'Booked by', 'Service', 'PO', 'Minutes', 'Amount (ex VAT)', 'Status']];
    S.data.bookings.filter(b => Number(b.charge_total) > 0).forEach(b => rows.push([b.start_date, b.reference, b.deaf_person_name || b.client_name || '', (b.booker_id && S.data.team.find(p => p.id === b.booker_id) ? fullName(S.data.team.find(p => p.id === b.booker_id)) : ''), svc(b.service), b.po_number || '', b.actual_minutes || b.duration_minutes || '', Number(b.charge_total).toFixed(2), b.status]));
    return csv(`clickbsl-${(S.data.org.name || 'spend').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-spend.csv`, rows);
  }
  if (act === 'tab') { S.ui.tab = t.dataset.tab; S.ui.cancel = null; return draw(); }
  if (act === 'svc') { S.ui.form.service = t.dataset.svc; return draw(); }
  if (act === 'book-for') { S.ui.tab = 'book'; draw(); const s = root.querySelector('#f-client'); if (s) s.value = t.dataset.id; return; }
  if (act === 'cancel') { S.ui.cancel = t.dataset.id; S.ui.amend = null; return draw(); }
  if (act === 'keep') { S.ui.cancel = null; return draw(); }
  if (act === 'confirm-cancel-series') {
    const { data, error } = await sb.rpc('cancel_series', { p_booking: t.dataset.id, p_reason: root.querySelector('#cx-reason')?.value || '' });
    if (error) return flash(error.message, true);
    S.ui.cancel = null; await load();
    return flash(`${data.cancelled} sessions cancelled and the repeats stopped.${data.late ? ' One or more were short notice with an interpreter already booked, so the late-cancellation charge applies to those.' : ''}`);
  }
  if (act === 'confirm-cancel') {
    const { data, error } = await sb.rpc('cancel_booking', { p_booking: t.dataset.id, p_reason: root.querySelector('#cx-reason')?.value || '' });
    if (error) return flash(error.message, true);
    S.ui.cancel = null; await load();
    return flash(data === 'cancelled_late' ? 'Booking cancelled. As it was short notice and an interpreter was already booked, the late-cancellation charge applies.' : 'Booking cancelled.');
  }
  if (act === 'submit-booking') {
    const v = id => root.querySelector(id)?.value?.trim() || '';
    const town = v('#f-town'), pc = (town.match(/[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i) || [''])[0];
    const p = { client_id: v('#f-client'), deaf_person_name: v('#f-name'), support_type: v('#f-support'), booking_purpose: v('#f-purpose'), summary: v('#f-summary'),
      appointment_type: APPTS.find(t => PURPOSES[t].some(x => x[0] === v('#f-purpose'))) || 'other',
      service: S.ui.form.service, interpreters_needed: v('#f-count'), start_date: v('#f-date'), start_time: v('#f-time'), duration_minutes: v('#f-dur'),
      po_number: v('#f-po'), address: v('#f-addr'), town: town.replace(pc, '').trim(), postcode: pc.toUpperCase(), platform: v('#f-plat'), meeting_link: v('#f-link'), notes: v('#f-notes') };
    if (!p.client_id && !p.deaf_person_name) return flash('Choose who the booking is for, or type their name.', true);
    if (!p.booking_purpose) return flash('Choose what kind of booking it is.', true);
    if (p.service === 'onsite' && !p.address) return flash('Please add the address.', true);
    const rpt = v('#f-rpt') || 'once', rCount = v('#f-rcount') ? Number(v('#f-rcount')) : null, rUntil = v('#f-runtil') || null;
    if (rpt !== 'once' && rCount !== null && rCount < 2) return flash('A repeating booking needs at least 2 sessions.', true);
    if (rpt !== 'once' && rUntil && rUntil <= p.start_date) return flash('The last date needs to be after the first session.', true);
    const { data, error } = await sb.rpc('org_create_booking', { p });
    if (error) return flash(error.message, true);
    let extra = '';
    if (rpt !== 'once') {
      const { data: row } = await sb.from('my_bookings').select('id').eq('reference', data).maybeSingle();
      const sr = row ? await sb.rpc('start_series', { p_booking: row.id, p_repeats: rpt, p_until: rCount ? null : rUntil, p_count: rCount }) : { error: { message: 'booking not found' } };
      extra = sr.error ? ` It couldn't be set to repeat (${sr.error.message}): please contact us to set that up.` : ` It repeats: ${sr.data.sessions} sessions are booked${sr.data.status === 'active' ? ' so far, and more are added as the weeks go by' : ''}.`;
    }
    S.ui.form = { service: 'onsite' }; S.ui.tab = 'bookings'; await load();
    return flash(`Booking request ${data} sent.${extra} We'll email you once an interpreter is confirmed.`);
  }
  if (act === 'add-member') {
    const v = id => root.querySelector(id)?.value?.trim() || '';
    const { error } = await sb.rpc('org_add_member', { p_first: v('#m-first'), p_last: v('#m-last'), p_email: v('#m-email'), p_phone: v('#m-phone'), p_is_booker: !!root.querySelector('#m-booker')?.checked });
    if (error) return flash(error.message, true);
    await load(); return flash('Added to your team.');
  }
}

root.addEventListener('change', e => {
  if (e.target.dataset.change === 'org') { S.ui.org = e.target.value; S.data = null; draw(); load(); }
  if (e.target.dataset.change === 'who') { S.ui.who = e.target.value; draw(); }
});
