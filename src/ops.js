// ===== Bookings & operations (Lucy / Sabrina) =====
async function LOAD() {
  if (typeof S !== 'undefined' && S.ui) S.ui.est = {};
  const [bookings, funding, people, offers, avail, sheets, settings, payments, docs] = await Promise.all([
    q(sb.from('bookings').select('*').order('starts_at', { ascending: true, nullsFirst: false }).limit(2000)),
    q(sb.from('funding_accounts').select('*').order('end_date')),
    q(sb.from('people').select('*').contains('roles', ['interpreter'])),
    q(sb.from('booking_offers').select('*')),
    q(sb.from('availability').select('*').gte('ends_at', new Date().toISOString())),
    q(sb.from('timesheets').select('id,booking_id,interpreter_id,start_time,end_time,break_minutes,worked_minutes,miles,travel_minutes,notes,status,client_confirmed_at,client_note,submitted_at,decided_at,decided_by,reject_reason, expenses:timesheet_expenses(*)').in('status', ['submitted', 'confirmed', 'disputed']).order('submitted_at')),
    q(sb.from('app_settings').select('key, value')),
    q(sb.from('payment_events').select('*').order('received_at', { ascending: false }).limit(10)),
    q(sb.from('compliance_documents').select('*').eq('status', 'pending').order('submitted_at')),
  ]);
  const series = await sb.from('booking_series').select('*').order('first_date', { ascending: false }).limit(500).then(r => r.data || [], () => []);
  const proposals = await sb.from('proposals').select('*').order('created_at', { ascending: false }).limit(200).then(r => r.data || [], () => []);
  const messages = await sb.from('messages').select('id,booking_id,role,kind,hours_before,minutes_before,detail,to_name,to_email,to_phone,send_at,status,sent_via,error,sent_at').gte('created_at', new Date(Date.now() - 14 * 864e5).toISOString()).order('send_at', { ascending: false }).limit(300).then(r => r.data || [], () => []);
  // Charge and pay figures are staff only (timesheet_quotes), so they come separately from the timesheet.
  if (sheets.length) {
    const figs = await q(sb.from('timesheet_quotes').select('timesheet_id,quote').in('timesheet_id', sheets.map(t => t.id)));
    sheets.forEach(t => { t.quote = (figs.find(f => f.timesheet_id === t.id) || {}).quote; });
  }
  const paths = sheets.flatMap(t => (t.expenses || []).map(e => e.receipt_path).filter(Boolean));
  let urls = {};
  if (paths.length) { const { data } = await sb.storage.from('receipts').createSignedUrls(paths, 3600); (data || []).forEach(u => { if (u.signedUrl) urls[u.path] = u.signedUrl; }); }
  const cfg = Object.fromEntries((settings || []).map(r => [r.key, r.value]));
  const docUrls = {};
  if (docs.length) { const { data } = await sb.storage.from('compliance').createSignedUrls(docs.map(d => d.file_path), 3600); (data || []).forEach(u => { if (u.signedUrl) docUrls[u.path] = u.signedUrl; }); }
  const changes = await sb.from('booking_changes').select('*').gte('changed_at', new Date(Date.now() - 30 * 864e5).toISOString()).order('changed_at', { ascending: false }).limit(200).then(r => r.data || [], () => []);
  const sup = await loadSupport();
  if (!APPS_BG) { APPS_BG = true; setTimeout(bgApps, 0); }
  return { bookings, funding, interpreters: people, offers, avail, sheets, receiptUrls: urls, cfg, payments, docs, docUrls, messages, proposals, series, changes, sup };
}

// still needs someone: no lead interpreter, or a co-worked job with no co-worker yet
const NEED = b => (b.interpreter_id ? 0 : 1) + ((b.interpreters_needed || 1) > 1 && !b.coworker_id ? 1 : 0);
const OPEN = b => NEED(b) > 0 && !['cancelled', 'completed', 'timesheet_in', 'invoiced', 'paid'].includes(b.status);

function rank(b, D) {
  const s = startOf(b), e = endOf(b), out = [];
  for (const p of D.interpreters) {
    const reasons = []; let score = 0, blocked = null, warn = '';
    const name = [p.first_name, p.last_name].filter(Boolean).join(' ');
    if ((p.services || []).includes(b.service)) { score += 40; reasons.push(svc(b.service)); } else reasons.push('Service not listed');
    if ((p.specialisms || []).includes(b.appointment_type)) { score += 20; reasons.push(label(b.appointment_type) + ' specialist'); }
    // the client asked for a female or male interpreter: a different answer blocks, a blank one only warns
    const pref = ['female', 'male'].includes(b.interpreter_preference) ? b.interpreter_preference : null;
    if (pref && !p.gender) { score -= 15; warn = `Client asked for a ${pref} interpreter. Gender not on file: check first`; }
    else if (pref && p.gender !== pref) blocked = `Client asked for a ${pref} interpreter`;
    else if (pref) reasons.push(`${label(pref)}, as the client asked`);
    if (b.preferred_interpreter && name.toLowerCase().includes(b.preferred_interpreter.toLowerCase().split(' ')[0])) { score += 50; reasons.push('Requested by client'); }
    // mandatory documents: expired on the day blocks; a missing date is flagged for a manual check
    const need = b.support_type || 'interpreter';
    if (!PROFS(p).includes(need)) blocked = 'Not set up as ' + (need === 'interpreter' ? 'an interpreter' : need === 'csw' ? 'a CSW' : 'an electronic note-taker');
    if (need !== 'interpreter' && p.csw_level) reasons.push(p.csw_level);
    if (need === 'interpreter') {
      const tsliNo = (D.cfg && D.cfg.tsli_restricted) || TSLI_BLOCK;
      if (p.interpreter_level === 'TSLI') { reasons.push('TSLI (trainee)'); if (b.appointment_type === 'legal' || tsliNo.includes(b.booking_purpose)) blocked = blocked || 'Trainee interpreter (TSLI): can\'t take ' + (purposeLabel(b.booking_purpose) || label(b.appointment_type)).toLowerCase() + ' bookings'; }
      else if (p.interpreter_level === 'RSLI') reasons.push('RSLI');
      else { score -= 5; reasons.push('RSLI or TSLI not on file: check before offering'); }
    }
    const day = s ? d0(s) : today();
    for (const [k, lbl] of (need !== 'interpreter' ? [['dbs_expiry', 'DBS'], ['insurance_expiry', 'Insurance']] : [['nrcpd_expiry', 'NRCPD'], ['dbs_expiry', 'DBS'], ['insurance_expiry', 'Insurance']])) {
      if (!p[k]) { score -= 15; reasons.push(lbl + ' date not on file: check before offering'); }
      else if (pd(p[k]) < day) blocked = blocked || lbl + ' expires before this session';
    }
    if (p.rtw_expiry && pd(p.rtw_expiry) < day) blocked = blocked || 'Right to work expires before this session';
    else if (!p.rtw_checked_on) reasons.push('Right to work not checked yet');
    if (need === 'interpreter' && p.nrcpd_expiry && pd(p.nrcpd_expiry) >= day) score += 10;
    if (p.id === b.interpreter_id) blocked = 'Already the lead interpreter on this job';
    if (s && e) {
      const clash = D.bookings.find(x => x.id !== b.id && (x.interpreter_id === p.id || x.coworker_id === p.id) && x.status !== 'cancelled' && startOf(x) && overlaps(s, e, startOf(x), endOf(x)));
      if (clash) blocked = blocked || 'Already booked (' + clash.reference + ')';
      const off = D.avail.find(a => a.interpreter_id === p.id && a.kind === 'unavailable' && overlaps(s, e, new Date(a.starts_at), new Date(a.ends_at)));
      if (off) blocked = blocked || 'Marked unavailable';
    }
    const offer = D.offers.find(o => o.booking_id === b.id && o.interpreter_id === p.id);
    out.push({ p, name, score, reasons, blocked, warn, offer });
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
  const tsBy = {}; (D.sheets || []).forEach(t => { (tsBy[t.booking_id] = tsBy[t.booking_id] || []).push(t); });
  const rc = D.cfg?.rate_card || {}, autoH = rc.auto_confirm_hours || 48;
  const confState = t => t.status === 'disputed' ? '<span class="b r">Client queried</span>' : t.status === 'confirmed' ? '<span class="b g">Client confirmed</span>' : (Date.now() - new Date(t.submitted_at) > autoH * 36e5 ? '<span class="b g">Auto-confirmed</span>' : rc.client_confirmation_required ? '<span class="b a">Awaiting client</span>' : '<span class="b g">Ready to approve</span>');
  const hm = m => { m = Math.round(m || 0); return (m >= 60 ? Math.floor(m / 60) + 'h' : '') + (m % 60 ? (m >= 60 ? ' ' : '') + (m % 60) + 'm' : ''); };
  const gbp2 = v => v == null || v === '' ? '–' : '£' + Number(v).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pname = id => { const p = D.interpreters.find(x => x.id === id); return p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : ''; };
  const upcoming = live.filter(b => b.interpreter_id && startOf(b) && startOf(b) >= t0 && startOf(b) < addDays(t0, 15));
  if (!S.ui.sel || !unfilled.find(b => b.id === S.ui.sel)) S.ui.sel = unfilled[0]?.id || null;
  const sel = unfilled.find(b => b.id === S.ui.sel);
  S.ui.pick = S.ui.pick || {};

  const tab = S.ui.tab || '';
  let matches = '';
  if (sel && !tab) {
    const r = rank(sel, D);
    // expected charge, pay and margin per candidate (from their rate card and pay card); fetched once per booking
    S.ui.est = S.ui.est || {};
    if (!S.ui.est[sel.id]) {
      S.ui.est[sel.id] = 'loading';
      sb.rpc('booking_estimate', { p_booking: sel.id, p_people: r.filter(m => !m.blocked).map(m => m.p.id) })
        .then(({ data }) => { S.ui.est[sel.id] = Object.fromEntries((Array.isArray(data) ? data : []).map(e => [e.person_id, e])); if (S.ui.sel === sel.id) draw(); });
    }
    const E = typeof S.ui.est[sel.id] === 'object' ? S.ui.est[sel.id] : {}, e0 = Object.values(E)[0];
    const minM = Number(((D.cfg || {}).finance || {}).min_margin_pct ?? 20);
    matches = `<div class="card match"><div class="row" style="justify-content:space-between"><div><h2 style="margin:0">${esc(sel.reference)} · ${esc(sel.client_name || '')}</h2>
      <div class="muted small">${when(sel)} · ${hrs(sel.duration_minutes)} · ${svc(sel.service)} · ${where(sel)} · ${who(sel)}${sel.interpreters_needed > 1 ? ' · needs ' + sel.interpreters_needed : ''}</div>
      <div class="muted small">${esc(aboutLine(sel))}${sel.preferred_interpreter ? ' · asked for ' + esc(sel.preferred_interpreter) : ''}${sel.interpreter_preference && !['any', 'specific'].includes(sel.interpreter_preference) ? ' · ' + esc(sel.interpreter_preference) + ' interpreter' : ''}${sel.funding_type ? ' · funding: ' + esc(label(sel.funding_type)) : ''}</div></div>
      <div class="row" style="gap:8px"><button class="sec" data-act="mb-open" data-id="${sel.id}">Manage booking</button><button class="mag" data-act="send-offers" ${Object.values(S.ui.pick).some(Boolean) ? '' : 'disabled'}>Send offers</button></div></div>
      ${sel.notes ? `<div class="msg small">${esc(sel.notes)}</div>` : ''}
      ${serPanel(sel, D)}
      ${(() => { const f = D.funding.find(x => x.id === sel.funding_id) || D.funding.find(x => x.holder_id && x.holder_id === sel.client_id && ['active', 'low'].includes(x.status)); return f && fundAvail(f) != null && fundAvail(f) < 0 ? `<div class="msg small" style="border-color:#d43b3b">Funding ${esc(f.reference)} is overbooked: upcoming sessions need more than is left (${f.award_amount != null ? gbp(f.amount_remaining) + ' left, ' + gbp(f.amount_reserved) + ' held' : num(f.minutes_remaining) + ' min left, ' + num(f.minutes_reserved) + ' held'}). Check with the client before confirming.</div>` : ''; })()}
      ${(() => { const low = r.filter(m => !m.blocked && E[m.p.id] && E[m.p.id].margin != null && E[m.p.id].margin < minM);
        if (sel.margin_approved_at) return `<div class="small" style="margin-top:6px"><span class="b g">Margin approved</span> ${esc(sel.margin_approval_reason || '')} <span class="muted">· ${new Date(sel.margin_approved_at).toLocaleDateString('en-GB')}</span></div>`;
        if (!low.length) return '';
        const fin = (S.me?.roles || []).some(x => ['finance', 'admin'].includes(x));
        return `<div class="msg small" style="margin-top:8px"><b>${low.length} candidate${low.length === 1 ? ' is' : 's are'} below the ${minM}% target margin.</b> ${fin ? `Approve to allow offers to them: <input id="mg-reason" placeholder="Reason (e.g. long-standing client, only qualified interpreter)" style="width:320px"> <button class="sm" data-act="mg-approve">Approve margin</button>` : 'Offers to them need finance approval first: ask finance to open this booking and approve it.'}</div>`; })()}
      ${e0 ? `<div class="small" style="margin-top:6px">Customer charge <b>${gbp2(e0.charge)}</b>${sel.interpreters_needed > 1 ? ` per ${sel.support_type === 'csw' ? 'CSW' : 'interpreter'} (<b>${gbp2(e0.charge * sel.interpreters_needed)}</b> total for ${sel.interpreters_needed})` : ''} <span class="muted">(${esc(e0.customer_card || 'no card')}, ${esc(e0.customer_unit || '')}${e0.premium ? ', ' + esc(e0.premium) + ' premium' : ''})</span> · the same whoever is allocated</div>` : ''}
      ${r.length ? `<table style="margin-top:10px"><tr><th></th><th>Interpreter</th><th>Score</th><th>Why</th><th>Pay · margin</th><th>Offer</th></tr>
      ${r.map(m => `<tr><td>${m.blocked || m.offer ? '' : `<input type="checkbox" data-act="pick" data-id="${m.p.id}" ${S.ui.pick[m.p.id] ? 'checked' : ''}>`}</td>
        <td><b>${esc(m.name)}</b><div class="muted small">${esc(m.p.base_postcode || '')}</div></td>
        <td>${m.blocked ? '<span class="b r">No</span>' : `<b>${m.score}</b>`}</td>
        <td class="small">${m.warn && !m.blocked ? `<div style="margin-bottom:4px"><span class="b a" style="white-space:normal">${esc(m.warn)}</span></div>` : ''}${esc(m.blocked || m.reasons.join(' · '))}</td>
        <td class="small">${E[m.p.id] ? `${E[m.p.id].internal_cost > 0 ? 'Employed · cost ' + gbp2(E[m.p.id].internal_cost) : gbp2(E[m.p.id].pay)}<div><span class="b ${E[m.p.id].margin == null ? '' : E[m.p.id].margin < 0 ? 'r' : E[m.p.id].margin < minM ? 'a' : 'g'}">${E[m.p.id].margin == null ? '–' : E[m.p.id].margin + '%'}</span>${E[m.p.id].margin != null && E[m.p.id].margin < 0 ? ' below cost' : E[m.p.id].margin != null && E[m.p.id].margin < minM ? ' below target' : ''}</div>` : m.blocked ? '' : '<span class="muted">…</span>'}</td>
        <td style="white-space:nowrap">${m.offer && !onJob(sel, m.p.id) ? offerBadge(m.offer) + ' ' : ''}${m.offer && m.offer.status === 'sent' ? `<button class="sm sec" data-act="mb-offer-remove" data-id="${m.offer.id}" title="Take this offer back: they can't accept it any more">Remove offer</button> ` : m.offer && !m.blocked ? `<button class="sm sec" data-act="mb-reoffer" data-id="${m.p.id}" title="Send them this offer again">Offer again</button> ` : ''}${!m.blocked ? `<button class="sm sec" data-act="assign" data-id="${m.p.id}" title="They've agreed (e.g. by phone): book them now, no offer needed">Assign now</button>${sel.series_id ? ` <button class="sm sec" data-act="ser-assign" data-id="${m.p.id}" title="Book them on this session and every later one in the series that still needs someone">Assign to series</button>` : ''}` : ''}</td></tr>`).join('')}</table>`
      : '<div class="empty">No interpreters on file yet. Add people with the interpreter role in Supabase.</div>'}
      <p class="muted small">Offers are recorded here and shown in the interpreter's portal. The first to accept gets the job. If someone has already agreed (for example on the phone), use <b>Assign now</b> to book them straight away${sel.series_id ? ', or <b>Assign to series</b> to book them for this and every later session' : ''}.</p></div>`;
  }

  // each of these has its own tab
  const fundCard = tab !== 'pay' ? '' : `<div class="card" id="fund-card" style="margin-top:16px"><h2>Funding alerts</h2>${alerts.length ? `<table><tr><th>Holder</th><th>Used</th><th>Ends</th><th>Status</th></tr>
      ${alerts.map(({ f, a }) => `<tr><td><b>${esc(f.holder_name || f.reference)}</b><div class="muted small">${esc(f.atw_reference || f.reference)}</div></td><td style="min-width:140px"><div class="bar"><i style="width:${funded(f)}%;background:${funded(f) >= 90 ? '#d43b3b' : '#004899'}"></i></div><div class="small muted">${gbp(f.amount_remaining)} left of ${gbp(f.award_amount)}</div>${fundHeld(f) ? `<div class="small muted">${fundHeld(f)}</div>` : ''}</td><td>${fdatey(f.end_date)}${f.renewal_reminder_days ? `<div class="small muted">${f.renewal_reminder_days}-day reminder flagged</div>` : ''}</td><td>${a === 'overbooked' ? '<span class="b r">Overbooked</span>' : badge(a === 'ending' ? 'pending' : a).replace('Pending', 'Ending soon')}</td></tr>`).join('')}</table>` : '<div class="empty">No funding alerts.</div>'}</div>`;
  const sheetsCard = tab !== 'sheets' ? '' : `<div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Timesheets in</h2>${sheets.length > 1 ? `<button class="sm" data-act="approve-ready">Approve all ready</button>` : ''}</div>
      ${S.ui.rejecting ? `<div class="msg" style="margin-top:10px"><b>Send this timesheet back?</b><div class="row" style="margin-top:6px"><input id="ts-rj-reason" placeholder="What needs changing" style="flex:1;min-width:200px"><button class="sm mag" data-act="ts-reject-go">Send back</button><button class="sm sec" data-act="ts-reject-cancel">Cancel</button></div></div>` : ''}
      ${sheets.length ? sheets.map(b => { const ts = tsBy[b.id] || []; return `<div style="border-top:1px solid #eef2f8;padding:10px 0">
        <div class="row" style="justify-content:space-between"><div><b>${esc(b.reference)}</b> · ${when(b)}<div class="muted small">${esc(b.client_name || b.deaf_person_name || '')}${b.organisation ? ' · ' + esc(b.organisation) : ''} · booked ${hrs(b.duration_minutes)}</div></div>
        <button class="sm" data-act="approve" data-id="${b.id}">Approve</button></div>
        ${ts.length ? ts.map(t => { const qt = t.quote || {}; return `<div class="small" style="margin-top:6px;padding:8px 10px;background:#f6f8fc;border-radius:10px">
          <div class="row" style="justify-content:space-between"><b>${esc(pname(t.interpreter_id) || b.interpreter_name || '')}</b>${confState(t)}</div>
          <div>${t.start_time ? esc(t.start_time) + '–' + esc(t.end_time) + ' · ' : ''}${hm(t.worked_minutes)} worked → <b>${hm(qt.billable)}</b> billed${t.miles ? ' · ' + t.miles + ' miles' : ''}${t.travel_minutes ? ' · ' + t.travel_minutes + ' min travel' : ''}</div>
          ${(t.expenses || []).length ? '<div>' + t.expenses.map(e => esc(label(e.kind)) + ' ' + gbp2(e.amount) + (e.receipt_path && D.receiptUrls[e.receipt_path] ? ` <a href="${esc(D.receiptUrls[e.receipt_path])}" target="_blank" rel="noopener">receipt</a>` : e.receipt_path ? '' : ' <span class="muted">(no receipt)</span>')).join(' · ') + '</div>' : ''}
          <div>Client <b>${gbp2(qt.charge)}</b> · Interpreter <b>${gbp2(qt.payout)}</b>${qt.charge ? ` · margin ${gbp2(qt.charge - qt.payout)}` : ''}</div>
          ${t.notes ? `<div class="muted">Note: ${esc(t.notes)}</div>` : ''}${t.client_note ? `<div class="muted">Client: ${esc(t.client_note)}</div>` : ''}
          <div class="row" style="margin-top:6px"><button class="sm sec" data-act="ts-link" data-id="${t.id}">Copy client confirm link</button><button class="sm sec" data-act="ts-reject" data-id="${t.id}">Send back</button><button class="sm sec" data-act="mb-open" data-id="${b.id}" data-mode="worked">Change times</button>${t.status === 'disputed' ? `<button class="sm" data-act="ts-resolve" data-id="${t.id}">Mark resolved</button>` : ''}</div></div>`; }).join('') : `<div class="small muted">Sent before itemised timesheets: ${hrs(b.actual_minutes)} worked.</div>`}
      </div>`; }).join('') + `<p class="muted small">Approving posts the client charge and interpreter pay to the ledger and takes the charge off the client's funding. Rates: ${esc(rc.version || 'rate card')}.</p>` : '<div class="empty">No timesheets waiting.</div>'}</div>`;
  const confirmedCard = tab !== 'book' ? '' : `<div class="card" style="margin-top:16px"><h2>Confirmed, next 14 days</h2>${upcoming.length ? `<table><tr><th>When</th><th>Client</th><th>Interpreter</th><th>Type</th><th>Where</th><th>Status</th><th></th></tr>
    ${upcoming.map(b => `<tr><td><b>${when(b)}</b><div class="muted small">${esc(b.reference)}</div></td><td>${esc(b.client_name || '')}</td><td>${esc(b.interpreter_name || '')}${b.coworker_name ? '<div class="muted small">+ ' + esc(b.coworker_name) + '</div>' : ''}</td><td>${svc(b.service)}</td><td>${where(b)}</td><td>${badge(b.status)}</td><td style="text-align:right"><button class="sm sec" data-act="mb-open" data-id="${b.id}">Manage</button></td></tr>`).join('')}</table>` : '<div class="empty">Nothing confirmed in the next 14 days.</div>'}</div>`;
  // on the Bookings tab: proposals that couldn't be booked and messages that failed (held ones don't count)
  const bookIssues = (D.proposals || []).filter(x => x.status === 'failed').length + (D.messages || []).filter(m => m.status === 'failed').length;
  const teamCard = tab !== 'team' ? '' : `<div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Interpreters, CSWs &amp; note-takers</h2><div class="row"><button class="sm sec" data-act="apps-open">${S.ui.appsOpen ? 'Hide applications' : 'Applications'}${appsNew() ? ` <span style="display:inline-block;min-width:18px;padding:1px 7px;margin-left:4px;border-radius:10px;background:#E6007E;color:#fff;font-size:12px;font-weight:700">${appsNew()} new</span>` : ''}</button><button class="sm" data-act="team-new">${S.ui.teamNew ? 'Close' : 'Add interpreter, CSW or note-taker'}</button></div></div>
    ${docsCard(D)}${S.ui.appsOpen ? appsCard() : ''}
    ${S.ui.teamNew ? `${S.ui.editId ? `<h3 style="margin:14px 0 0">Editing ${esc([S.ui.pre.first_name, S.ui.pre.last_name].filter(Boolean).join(' '))}</h3>` : appPicker()}<div class="grid g3" style="margin:14px 0">
      <input id="tn-first" placeholder="First name" value="${pv('first_name')}"><input id="tn-last" placeholder="Last name" value="${pv('last_name')}"><input id="tn-email" type="email" placeholder="Email (used to sign in)" value="${pv('email')}">
      <input id="tn-phone" placeholder="Mobile" value="${pv('phone')}"><select id="tn-gender"><option value="">Gender (optional)</option><option value="female" ${pv('gender') === 'female' ? 'selected' : ''}>Female</option><option value="male" ${pv('gender') === 'male' ? 'selected' : ''}>Male</option></select><input id="tn-postcode" placeholder="Base postcode" value="${pv('base_postcode')}">
      <input id="tn-radius" type="number" placeholder="Travel radius (miles)" value="${pv('travel_radius')}"><input id="tn-nrcpd" placeholder="NRCPD number (interpreters)" value="${pv('nrcpd_number')}"><label class="small">NRCPD expiry <input id="tn-nrcpd-exp" type="date" value="${pv('nrcpd_expiry')}"></label>
      <input id="tn-vat" placeholder="VAT number (if VAT registered)" value="${pv('vat_number')}"><label class="small">DBS expiry <input id="tn-dbs" type="date" value="${pv('dbs_expiry')}"></label><label class="small">Insurance expiry <input id="tn-ins" type="date" value="${pv('insurance_expiry')}"></label>
      <div class="small"><b>Works as</b><br>${SUPPORT.map(([v, l]) => `<label style="margin-right:10px"><input type="checkbox" class="tn-prof" value="${v}" ${(S.ui.pre ? PROFS(S.ui.pre) : ['interpreter']).includes(v) ? 'checked' : ''}> ${l}</label>`).join('')}</div>
      <label class="small">Interpreter level <select id="tn-level"><option value="">–</option>${LEVELS.map(([v, l]) => `<option value="${v}" ${pv('interpreter_level') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="small">CSW / note-taker level <select id="tn-csw-level"><option value="">–</option>${CSW_LEVELS.map(v => `<option ${pv('csw_level') === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <div class="small"><b>CSW skills</b><br>${CSW_SKILLS.map(([v, l]) => `<label style="margin-right:10px;white-space:nowrap"><input type="checkbox" class="tn-cswskill" value="${v}" ${S.ui.pre && (S.ui.pre.csw_skills || []).includes(v) ? 'checked' : ''}> ${l}</label>`).join(' ')}</div>
      <div class="small"><b>Services</b><br>${['onsite', 'remote', 'on_demand'].map(v => `<label style="margin-right:10px"><input type="checkbox" class="tn-svc" value="${v}" ${S.ui.pre && S.ui.pre.services.includes(v) ? 'checked' : ''}> ${svc(v)}</label>`).join('')}${!S.ui.pre ? '<div class="muted">Tick only what they\'ve told you. Leave blank if you\'re not sure: they can choose on their own dashboard.</div>' : !S.ui.pre.services.length ? '<div class="muted">No answer yet. They can choose on their own dashboard.</div>' : ''}</div>
      <div class="small" style="grid-column:span 2"><b>Specialisms</b><br>${APPTS.map(v => `<label style="margin-right:10px"><input type="checkbox" class="tn-spec" value="${v}" ${S.ui.pre && S.ui.pre.specialisms.includes(v) ? 'checked' : ''}> ${label(v)}</label>`).join('')}</div>
      <div><button data-act="team-save">${S.ui.editId ? 'Save changes' : 'Save'}</button></div>${S.ui.editId ? rtwSection() : '<p class="muted small" style="grid-column:1/-1;margin:0">Save them first, then use <b>Edit</b> on their row to record their right-to-work check.</p>'}</div>` : ''}
    ${D.interpreters.length ? `<table><tr><th>Name</th><th>Works as</th><th>Services</th><th>NRCPD</th><th>DBS</th><th>Insurance</th><th>Right to work</th><th>On demand</th><th></th></tr>
      ${D.interpreters.map(p => { const c = d => { const [r, t] = docRag(d); return `<span class="b ${r}">${esc(t)}</span>`; }; return `<tr><td><b>${esc([p.first_name, p.last_name].filter(Boolean).join(' '))}</b><div class="muted small">${esc(p.email || '')}${p.base_postcode ? ' · ' + esc(p.base_postcode) : ''}</div></td><td class="small"><b>${profLabel(p)}</b>${PROFS(p).includes('csw') && p.csw_level ? `<div class="muted small">${esc(p.csw_level)}</div>` : ''}</td><td class="small">${(p.services || []).map(svc).join(', ')}</td><td>${PROFS(p).includes('interpreter') ? c(p.nrcpd_expiry) : '<span class="muted small">n/a</span>'}</td><td>${c(p.dbs_expiry)}</td><td>${c(p.insurance_expiry)}</td><td>${rtwCell(p)}</td><td>${p.on_demand_online ? '<span class="b g">Online</span>' : '<span class="b">Offline</span>'}</td><td style="text-align:right"><button class="sm sec" style="margin-bottom:4px;white-space:nowrap" data-act="wf-open" data-id="${p.id}">Files</button> <button class="sm sec" style="white-space:nowrap" data-act="team-edit" data-id="${p.id}">Edit</button></td></tr>`; }).join('')}</table>` : '<div class="empty">No interpreters or CSWs yet. Add the first one above.</div>'}
    <p class="muted small">Interpreters and CSWs sign in to their portal with the email saved here. Offers only go to people set up for the booking's type (interpreter, CSW or note-taker); NRCPD is only needed for interpreting. A TSLI (trainee) isn't offered operations, mental health, legal or police work. Changes here update the CRM contact, and dates changed in the CRM come across within 10 minutes.</p></div>`;
  // a tile that opens its tab
  const go = (id, html, to = '') => html.replace('<div class="tile', `<div data-act="cal-tab" data-id="${id}" data-to="${to}" title="Open this tab" style="cursor:pointer" class="tile`);

  const panel = mbCard(D) || wfCard(D);
  return `<div ${panel ? 'inert' : ''}><div class="row" style="justify-content:space-between"><div><h1>Bookings</h1><div class="muted">${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</div></div>
    <div class="row" style="gap:8px"><input id="mb-q" data-change="mb-find" type="search" placeholder="Find a booking: reference, client or interpreter" aria-label="Find a booking" value="${esc(S.ui.mbq || '')}" style="width:330px;max-width:100%"><button class="sec" data-act="mb-find">Find</button>
    <button class="mag" data-act="nb-open">${S.ui.nb ? 'Close new booking' : '+ New booking'}</button></div></div>
  <div class="seg mainnav" role="tablist" style="margin-top:12px;flex-wrap:wrap">${[['', 'To do'], ['book', 'Bookings', bookIssues], ['cal', 'Calendar'], ['pay', 'Payments', alerts.length], ['sheets', 'Timesheets', sheets.length], ['team', 'Interpreters, CSWs &amp; note-takers', (D.docs || []).length + appsNew()], ['notes', 'Team notes']].map(([k, l, n]) => `<button role="tab" aria-selected="${tab === k}" class="${tab === k ? 'on' : ''}" data-act="cal-tab" data-id="${k}">${l}${n ? ` <span class="tabn">${n}</span>` : ''}</button>`).join('')}</div>
  ${mbFound(D)}
  ${S.ui.nb ? nbCard(D) : ''}
  ${tab ? `<div id="sup-alert">${D.sup ? supAlertHtml(D.sup.open.filter(x => x.kind === 'live_call' && x.status === 'waiting'), D.sup) : ''}</div>${tab === 'cal' ? calCard(D) : tab === 'book' ? confirmedCard + seriesCard(D) + proposalsCard(D) + messagesCard(D) : tab === 'pay' ? paymentsCard(D) + fundCard : tab === 'sheets' ? sheetsCard : tab === 'team' ? teamCard : notesCard(D)}` : `
  <div class="tiles">
    ${tile('New requests', requests.length, 'waiting to be worked', requests.length ? 'a' : 'g')}
    ${tile('Awaiting cover, next 7 days', urgent.length, unfilled.length + ' awaiting cover in total', urgent.length ? 'r' : 'g')}
    ${go('book', tile('Today', todays.length, todays.filter(b => !b.interpreter_id).length + ' without an interpreter'))}
    ${go('pay', tile('Funding alerts', alerts.length, 'low, overbooked, used up or ending soon', alerts.some(x => x.a === 'overbooked') ? 'r' : alerts.length ? 'a' : 'g'), 'fund-card')}
    ${go('sheets', tile('Timesheets in', sheets.length, 'ready to approve'))}
    ${tile('Help & support', D.sup ? D.sup.open.length + D.sup.feedback.filter(r => r.status === 'new').length : 0, 'client messages, calls and feedback', D.sup && D.sup.open.some(r => r.status === 'waiting') ? 'r' : D.sup && D.sup.open.length ? 'a' : 'g')}
  </div>
  ${supportStaffCard(D)}
  ${changesCard(D)}
  <div class="grid" style="margin-top:16px;grid-template-columns:minmax(320px,1fr) 2fr">
    <div class="card"><h2>Bookings awaiting cover</h2>${unfilled.length ? `<table><tr><th>When</th><th>Client</th><th>Type</th></tr>
      ${unfilled.map(b => `<tr class="click ${b.id === S.ui.sel ? 'sel' : ''}" data-act="sel" data-id="${b.id}"><td><b>${when(b)}</b><div class="muted small">${esc(b.reference)}</div>${b.series_id ? `<div>${seriesTag(b, serOf(b, D))}</div>` : ''}</td><td>${esc(b.client_name || '–')}<div class="muted small">${esc(b.organisation || '')}</div></td><td>${svc(b.service)}<div>${b.interpreter_id ? '<span class="b a">Needs co-worker</span>' : badge(b.status)}${(D.changes || []).some(c => c.booking_id === b.id && !c.seen_at) ? ' <span class="b bl">Changed by client</span>' : ''}</div></td></tr>`).join('')}</table>` : '<div class="empty">Nothing awaiting cover. 🎉</div>'}</div>
    ${matches || '<div class="card"><div class="empty">Pick a booking on the left to see matches.</div></div>'}
  </div>`}</div>${panel}`;
}

const DOC_LABEL = { nrcpd: 'NRCPD registration', dbs: 'DBS certificate', insurance: 'Insurance certificate', rtw: 'Right to work (renewed)', rsli: 'New NRCPD badge: now an RSLI' };
const RTW_DOCS = [['uk_passport', 'British passport'], ['irish_passport', 'Irish passport or passport card'], ['share_code', 'Home Office online check (share code)'], ['birth_certificate', 'UK birth or adoption certificate + NI number'], ['other', 'Other document']];
const rtwCell = p => !p.rtw_checked_on ? '<span class="b r">Not checked</span>' : p.rtw_expiry ? (([r, t]) => `<span class="b ${r}">${esc(t)}</span>`)(docRag(p.rtw_expiry)) : `<span class="b g">Checked ${fdatey(p.rtw_checked_on)}</span>`;
// right-to-work checks for the person being edited: record a new one, see the history
function rtwSection() {
  const p = S.ui.pre || {}, list = S.ui.rtw || [];
  const nm = id => { const x = (D0().interpreters || []).find(y => y.id === id); return x ? [x.first_name, x.last_name].filter(Boolean).join(' ') : ''; };
  return `<div style="grid-column:1/-1;margin-top:6px;padding:12px 14px;border-radius:12px;background:#f3f6fb"><b>Right to work</b> ${rtwCell(p)}
    <div class="grid g3" style="margin-top:8px">
      <label class="small">Document checked<br><select id="rtw-type">${RTW_DOCS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>
      <label class="small">Share code <span class="muted">(online checks)</span><br><input id="rtw-code" placeholder="e.g. W12 34X 5YZ"></label>
      <label class="small">Checked on<br><input id="rtw-date" type="date" value="${new Date().toISOString().slice(0, 10)}"></label>
      <label class="small">Permission ends <span class="muted">(leave blank if no time limit)</span><br><input id="rtw-exp" type="date"></label>
      <label class="small">Copy of the document or online check (PDF or photo)<br><input id="rtw-file" type="file" accept="application/pdf,image/*"></label>
      <label class="small">Note <span class="muted">(optional)</span><br><input id="rtw-note" placeholder="e.g. Seen original in person"></label>
    </div>
    <div class="row" style="margin-top:8px"><button class="sm" data-act="rtw-save">Record check</button><span class="muted small">British and Irish passports have no time limit. For a share code, use the date their permission ends from the Home Office page.</span></div>
    ${list.length ? `<table style="margin-top:8px">${list.map(c => `<tr><td class="small"><b>${fdatey(c.checked_on)}</b><div class="muted small">by ${esc(nm(c.checked_by) || 'staff')}</div></td><td class="small">${esc((RTW_DOCS.find(x => x[0] === c.doc_type) || [, c.doc_type])[1])}${c.share_code ? ' · ' + esc(c.share_code) : ''}${c.note ? `<div class="muted small">${esc(c.note)}</div>` : ''}</td><td class="small">${c.expiry ? 'ends ' + fdatey(c.expiry) : 'no time limit'}</td><td class="small">${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">View copy</a>` : ''}</td></tr>`).join('')}</table>` : '<p class="muted small" style="margin:6px 0 0">No checks recorded yet.</p>'}</div>`;
}
async function loadRtw(pid) {
  const { data } = await sb.from('right_to_work_checks').select('*').eq('person_id', pid).order('checked_on', { ascending: false });
  const rows = data || [];
  const paths = rows.map(c => c.file_path).filter(Boolean);
  const { data: urls } = paths.length ? await sb.storage.from('compliance').createSignedUrls(paths, 3600) : { data: [] };
  const u = Object.fromEntries((urls || []).map(x => [x.path, x.signedUrl]));
  S.ui.rtw = rows.map(c => ({ ...c, url: u[c.file_path] }));
}
// ---- one worker's record: details, files and right to work (staff only) ----
const WF_KINDS = [['cv', 'CV'], ['photo', 'Photo'], ['qualification', 'Qualification'], ['agreement', 'Agreement'], ['id', 'ID document'], ['other', 'Something else, or an older copy'], ['dbs', 'DBS certificate'], ['insurance', 'Insurance certificate'], ['nrcpd', 'NRCPD card']];
const WF_LABEL = { ...Object.fromEntries(WF_KINDS), other: 'Other' };
const WF_DATED = ['dbs', 'insurance', 'nrcpd'];
const WF_GROUPS = [['CV and photo', ['cv', 'photo']], ['Qualifications', ['qualification']], ['Agreements', ['agreement']], ['ID and other papers', ['id', 'other']]];
const wfName = p => [p.first_name, p.last_name].filter(Boolean).join(' ');
// a right-to-work file shows once: from its check if there is one, otherwise from the document itself
const wfDocs = () => S.ui.wf.docs.filter(d => d.kind !== 'rtw' || d.status === 'pending' || !(S.ui.rtw || []).some(c => c.document_id === d.id || c.file_path === d.file_path));
async function wfLoad(id) {
  const [docs, files] = await Promise.all([
    q(sb.from('compliance_documents').select('*').eq('person_id', id).neq('status', 'rejected').order('submitted_at', { ascending: false })),
    q(sb.from('worker_files').select('*').eq('person_id', id).order('added_at', { ascending: false })), loadRtw(id)]);
  const more = await sb.from('person_details').select('*').eq('person_id', id).maybeSingle().then(r => r.error ? null : r.data || {});
  const paths = [...docs, ...files].map(x => x.file_path), urls = {};
  if (paths.length) { const { data } = await sb.storage.from('compliance').createSignedUrls(paths, 3600); (data || []).forEach(u => { if (u.signedUrl) urls[u.path] = u.signedUrl; }); }
  const W = S.ui.wf; if (W && W.id === id) Object.assign(W, { docs, files, urls, more, ready: true });
}
function wfClose() { const id = S.ui.wf && S.ui.wf.id; S.ui.wf = null; S.ui.editId = null; S.ui.pre = null; draw(); root.querySelector(`[data-act="wf-open"][data-id="${id}"]`)?.focus({ preventScroll: true }); }
document.addEventListener('keydown', e => { if (e.key === 'Escape' && S.ui.wf && !S.ui.wf.add && !S.ui.wf.edit && !S.ui.wf.busy && S.ui.wf.tab !== 'rtw') wfClose(); });
function wfRow(title, sub, badge, url, name) {
  return `<div class="wf-r"><div class="wf-t"><b>${esc(title)}</b><div class="muted small" style="overflow-wrap:anywhere">${esc(sub)}</div></div><div class="wf-s">${badge || ''}</div><div class="wf-l">${url ? `<a class="btn wf-b" href="${esc(url)}" target="_blank" rel="noopener" aria-label="Open ${esc(name)}">Open</a> <a class="btn wf-b" href="${esc(url + '&download=' + encodeURIComponent(name))}" aria-label="Download ${esc(name)}">Download</a>` : '<span class="muted small">file missing</span>'}</div></div>`;
}
function wfFiles(p) {
  const W = S.ui.wf; if (W.error) return `<div class="msg err">${esc(W.error)}</div>`; if (!W.ready) return '<div class="empty">Loading files…</div>';
  const u = x => W.urls[x.file_path], best = {};
  W.docs.filter(d => d.status === 'accepted').forEach(d => { if (!best[d.kind] || String(d.expiry || '') > best[d.kind]) best[d.kind] = String(d.expiry || ''); });
  const checked = wfDocs().map(d => wfRow(d.kind === 'rtw' ? 'Right to work' : DOC_LABEL[d.kind] || d.kind, d.file_name || 'File',
    d.status === 'pending' ? '<span class="b a">Waiting to be checked</span>' : String(d.expiry || '') < best[d.kind] ? '<span class="b">Older copy</span>' : d.expiry ? (([r, t]) => `<span class="b ${r}">${esc(t)}</span>`)(docRag(d.expiry)) : '<span class="b">No date</span>', u(d), d.file_name || 'file'))
    .concat((S.ui.rtw || []).filter(c => c.file_path).map((c, n) => wfRow('Right to work', c.file_name || 'File', n ? '<span class="b">Older check</span>' : rtwCell(p), c.url, c.file_name || 'file')));
  const has = k => W.docs.some(d => d.kind === k), need = [PROFS(p).includes('interpreter') && !has('nrcpd') && !has('rsli') && 'NRCPD card', !has('dbs') && 'DBS certificate', !has('insurance') && 'insurance certificate', !p.rtw_checked_on && !has('rtw') && 'right to work document', !W.files.some(f => f.kind === 'cv') && 'CV', !W.files.some(f => f.kind === 'photo') && 'photo'].filter(Boolean);
  const ask = `mailto:${encodeURIComponent(p.email || '')}?subject=${encodeURIComponent('Documents we need from you')}&body=${encodeURIComponent(`Hi ${p.first_name || ''},\n\nPlease could you send us:\n\n${need.map(x => '- ' + x[0].toUpperCase() + x.slice(1)).join('\n')}\n\nThank you,\nClickBSL`)}`;
  const A = W.add;
  return `<div class="row" style="justify-content:space-between;margin-top:14px"><span class="muted small">Only staff can see this page.</span><button class="sm" data-act="wf-add">${A ? 'Cancel' : '+ Add a file'}</button></div>
    ${A ? `<div style="margin-top:10px;padding:12px 14px;border-radius:12px;background:#f3f6fb"><div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(200px,1fr))">
      <label class="small">What is it?<br><select id="wf-kind" data-change="wf-kind" style="width:100%">${WF_KINDS.map(([v, l]) => `<option value="${v}" ${A.kind === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      <label class="small">File <span class="muted">(up to 10 MB)</span><br><input id="wf-file" type="file" accept="application/pdf,image/*,.doc,.docx" style="width:100%"></label>
      ${WF_DATED.includes(A.kind) ? `<label class="small">Expiry date<br><input id="wf-exp" type="date" style="width:100%"></label><label class="small">Number <span class="muted">(optional)</span><br><input id="wf-num" style="width:100%"></label>` : ''}</div>
      <div class="row" style="margin-top:10px"><button class="sm" data-act="wf-save" ${W.busy ? 'disabled' : ''}>${W.busy ? 'Saving…' : 'Save file'}</button>${WF_DATED.includes(A.kind) ? '<span class="muted small">Check the file first. Saving also updates this date on their record and in the CRM.</span>' : ''}</div></div>` : ''}
    <h3 style="margin:16px 0 4px">Documents we check</h3>${checked.length ? checked.join('') : '<p class="muted small" style="margin:0">None yet.</p>'}
    ${WF_GROUPS.map(([t, ks]) => { const l = W.files.filter(f => ks.includes(f.kind)); return l.length ? `<h3 style="margin:16px 0 4px">${t}</h3>${l.map(f => wfRow(WF_LABEL[f.kind], f.file_name, '', u(f), f.file_name)).join('')}` : ''; }).join('')}
    ${need.length ? `<div style="margin-top:16px;padding:12px 14px;border-radius:12px;background:#fff7e6"><b>Still missing:</b> ${esc(need.join(', '))}.${p.email ? ` <a href="${esc(ask)}">Write to ${esc(p.first_name || 'them')}</a> <span class="muted small">(opens an email for you to check and send)</span>` : ''}</div>` : ''}`;
}
function wfDetails(p) {
  const d = x => x ? esc(x) : '<span class="muted">Not held</span>', l = (a, f) => a && a.length ? esc(a.map(f).join(', ')) : d('');
  const rows = [['Email', d(p.email)], ['Mobile', d(p.phone)], ['Base postcode', d(p.base_postcode)], ['Travel radius', p.travel_radius_miles ? esc(p.travel_radius_miles) + ' miles' : d('')], ['Services', l(p.services, svc)], ['Specialisms', l(p.specialisms, label)],
    ['Gender', p.gender ? esc(label(p.gender)) : d('')], ['Interpreter level', d(p.interpreter_level)], ['CSW / note-taker level', d(p.csw_level)], ['CSW skills', l(p.csw_skills, cswSkill)], ['NRCPD number', d(p.nrcpd_number)]];
  return `<table style="margin-top:12px">${rows.map(([k, v]) => `<tr><td class="muted" style="width:200px">${k}</td><td>${v}</td></tr>`).join('')}</table><button class="sm" data-act="team-edit" data-id="${p.id}">Edit details</button>${wfMore()}`;
}
// person_details: staff-only extras with no box on the team form. Saving sends nothing and doesn't go to the CRM.
const WF_MORE = [['availability', 'Availability'], ['work_areas', 'Work areas they want'], ['dbs_update_service', 'On the DBS Update Service'], ['dbs_level', 'DBS level'], ['referees', 'Referees', 1], ['notes', 'Notes', 1]];
function wfMore() {
  const W = S.ui.wf, M = W.more; if (!W.ready || !M) return '';
  const yn = v => v === 'yes' ? 'Yes' : v === 'no' ? 'No' : '', show = v => v ? `<span style="white-space:pre-line;overflow-wrap:anywhere">${esc(v)}</span>` : '<span class="muted">Not held</span>';
  return `<h3 style="margin:22px 0 2px">More details</h3><p class="muted small" style="margin:0 0 8px">Only staff can see these. Check availability with them before you rely on it.</p>
    ${W.edit ? `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr))">${WF_MORE.map(([k, l, long]) => `<label class="small" ${long ? 'style="grid-column:1/-1"' : ''}>${l}<br>${k === 'dbs_update_service' ? `<select id="wm-${k}" style="width:100%">${[['', 'Not known'], ['yes', 'Yes'], ['no', 'No']].map(([v, t]) => `<option value="${v}" ${(M[k] || '') === v ? 'selected' : ''}>${t}</option>`).join('')}</select>`
      : long ? `<textarea id="wm-${k}" rows="4" maxlength="${k === 'notes' ? 2000 : 1000}" style="width:100%">${esc(M[k] || '')}</textarea>` : `<input id="wm-${k}" maxlength="${k === 'dbs_level' ? 100 : 500}" value="${esc(M[k] || '')}" style="width:100%">`}</label>`).join('')}</div>
      <div class="row" style="margin-top:10px"><button class="sm" data-act="wm-save">Save</button><button class="sm sec" data-act="wm-edit">Cancel</button></div>`
      : `<table>${WF_MORE.map(([k, l]) => `<tr><td class="muted" style="width:200px">${l}</td><td>${show(k === 'dbs_update_service' ? yn(M[k]) : M[k])}</td></tr>`).join('')}</table><button class="sm" data-act="wm-edit">Edit more details</button>`}`;
}
async function wmSave(t) {
  const W = S.ui.wf, row = { person_id: W.id }; WF_MORE.forEach(([k]) => { row[k] = root.querySelector('#wm-' + k).value.trim() || null; });
  t.disabled = true;
  const { data, error } = await sb.from('person_details').upsert(row).select().single();
  if (error) { t.disabled = false; return flash(error.message, true); }
  if (S.ui.wf === W) { W.more = data; W.edit = false; draw(); } return flash('Details saved.');
}
function wfCard(D) {
  const W = S.ui.wf, p = W && D.interpreters.find(x => x.id === W.id); if (!p) return '';
  const pic = W.ready && W.files.find(f => f.kind === 'photo' && /\.(jpe?g|png|webp)$/i.test(f.file_path)), n = W.ready ? wfDocs().length + W.files.length + (S.ui.rtw || []).filter(c => c.file_path).length : 0;
  return `<div class="ov"><div class="card ov-box" id="wf-card" role="dialog" aria-modal="true" aria-label="Record for ${esc(wfName(p))}" tabindex="-1" style="max-width:820px">
    <style>#cbsl .wf-b{padding:5px 11px;font-size:12px;border-radius:8px;background:#e9eef6;color:#04193f}#cbsl .wf-r{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;padding:9px 0;border-bottom:1px solid #eef2f8}#cbsl .wf-t{flex:1 1 260px;min-width:0}#cbsl .wf-s{flex:0 1 auto}#cbsl .wf-l{white-space:nowrap;margin-left:auto}</style>
    <div class="ov-head"><div class="row" style="justify-content:space-between;flex-wrap:nowrap"><div class="row" style="gap:12px;flex-wrap:nowrap;min-width:0">${pic && W.urls[pic.file_path] ? `<img src="${esc(W.urls[pic.file_path])}" alt="" style="width:48px;height:48px;border-radius:50%;object-fit:cover;flex:none">` : ''}<div style="min-width:0"><h2 style="margin:0">${esc(wfName(p))}</h2><div class="muted small">${profLabel(p)}${p.email ? ' · ' + esc(p.email) : ''}</div></div></div><button class="sm sec" style="flex:none" data-act="wf-close">Close</button></div>
      <div class="seg" role="tablist" style="margin-top:10px">${[['details', 'Details'], ['files', 'Files' + (n ? ` (${n})` : '')], ['rtw', 'Right to work']].map(([k, t]) => `<button role="tab" aria-selected="${W.tab === k}" class="${W.tab === k ? 'on' : ''}" data-act="wf-tab" data-id="${k}">${t}</button>`).join('')}</div></div>
    ${W.tab === 'details' ? wfDetails(p) : W.tab === 'rtw' ? rtwSection() : wfFiles(p)}</div></div>`;
}
async function wfSave(t) {
  const W = S.ui.wf, f = root.querySelector('#wf-file')?.files?.[0], kind = W.add.kind, v = id => root.querySelector('#' + id)?.value.trim() || '';
  if (!f) return flash('Choose a file first.', true);
  if (f.size > 10 * 1024 * 1024) return flash('Files must be under 10 MB.', true);
  const expiry = v('wf-exp'), number = v('wf-num');
  if (WF_DATED.includes(kind) && !expiry) return flash('Add the expiry date.', true);
  t.disabled = true; W.busy = true;
  try {
    const path = `${S.user.id}/file-${W.id}-${Date.now().toString(36)}-${f.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
    const { error: ue } = await sb.storage.from('compliance').upload(path, f); if (ue) throw ue;
    const { error } = await sb.rpc('staff_add_worker_file', { p: { person_id: W.id, kind, file_path: path, file_name: f.name, expiry, number } }); if (error) throw error;
    W.add = null; W.busy = false; if (WF_DATED.includes(kind)) await load(); await wfLoad(W.id); draw(); return flash('File saved.');
  } catch (e) { W.busy = false; t.disabled = false; return flash(e.message || String(e), true); }
}
function docsCard(D) {
  if (!(D.docs || []).length) return '';
  const nm = id => { const p = D.interpreters.find(x => x.id === id); return p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : 'Interpreter'; };
  return `<div style="margin:14px 0;padding:12px 14px;border-radius:12px;background:#fff7e6"><b>Documents to check (${D.docs.length})</b>
    <table style="margin-top:6px">${D.docs.map(d => `<tr><td><b>${esc(nm(d.person_id))}</b><div class="muted small">sent ${new Date(d.submitted_at).toLocaleDateString('en-GB')}</div></td>
      <td>${esc(DOC_LABEL[d.kind] || d.kind)}${d.number ? `<div class="muted small">No. ${esc(d.number)}</div>` : ''}</td><td>Expires <b>${fdatey(d.expiry)}</b></td>
      <td>${D.docUrls[d.file_path] ? `<a href="${esc(D.docUrls[d.file_path])}" target="_blank" rel="noopener">View file</a>` : '<span class="muted small">file missing</span>'}</td>
      <td style="white-space:nowrap;text-align:right"><button class="sm" data-act="doc-ok" data-id="${d.id}">Accept</button> <button class="sm sec" data-act="doc-no" data-id="${d.id}">Send back</button></td></tr>`).join('')}</table>
    <p class="muted small" style="margin:6px 0 0">Check the file matches the expiry date before accepting. Accepting updates their record and the CRM.</p></div>`;
}
const pv = k => esc(S.ui.pre && S.ui.pre[k] != null ? S.ui.pre[k] : '');
const APP_STATUS = { new: ['', 'New'], on_hold: ['a', 'On hold'], rejected: ['r', 'Rejected'], approved: ['g', 'Approved'] };
const appWho = x => [...(x.professions || []).map(v => supShort(v)), x.interpreter_level].filter(Boolean).join(' · ') || esc(x.app_type || 'Applicant');
// applications are fetched once in the background so the button can show how many are new;
// a link ending #applications (as in the new-applicant email) opens the list straight away
let APPS_BG = false;
async function bgApps() {
  try {
    const { data, error } = await sb.functions.invoke('lsp-applicants');
    if (!error && data && Array.isArray(data.applicants) && !Array.isArray(S.ui.apps)) S.ui.apps = data.applicants;
  } catch (e) { /* the button still works; it just shows no count */ }
  if (location.hash === '#applications' && !S.ui.appsOpen) { S.ui.appsOpen = true; S.ui.tab = 'team'; if (!Array.isArray(S.ui.apps)) await loadApps(); }
  draw();
  if (location.hash === '#applications') setTimeout(() => { const el = document.getElementById('cbsl-apps'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 50);
}
const appsNew = () => Array.isArray(S.ui.apps) ? S.ui.apps.filter(x => x.status === 'new').length : 0;
async function loadApps() {
  S.ui.apps = 'loading'; draw();
  try {
    const { data, error } = await sb.functions.invoke('lsp-applicants');
    S.ui.apps = error || !data || data.error ? { error: (data && data.error) || (error && error.message) || 'unknown' } : data.applicants;
  } catch (e) { S.ui.apps = { error: e.message || String(e) }; }
}
// every application from the website, with its status: New, On hold, Rejected or Approved (added to the portals)
function appsCard() {
  const a = S.ui.apps;
  const box = inner => `<div id="cbsl-apps" style="margin:14px 0;padding:12px 14px;border-radius:12px;background:#f3f6fb"><div class="row" style="justify-content:space-between"><b>Applications</b>${Array.isArray(a) ? `<label class="small"><input type="checkbox" data-change="apps-all" ${S.ui.appsAll ? 'checked' : ''}> Show approved and rejected</label>` : ''}</div>${inner}</div>`;
  if (a === 'loading' || !a) return box('<p class="small muted" style="margin:6px 0 0">Loading applications from the CRM…</p>');
  if (a.error) return box(`<p class="small muted" style="margin:6px 0 0">Couldn't load applications from the CRM (${esc(a.error)}).</p>`);
  const order = { new: 0, on_hold: 1, approved: 2, rejected: 3 };
  const list = a.filter(x => S.ui.appsAll || ['new', 'on_hold'].includes(x.status)).sort((x, y) => order[x.status] - order[y.status] || String(y.app_date || y.added || '').localeCompare(String(x.app_date || x.added || '')));
  const counts = Object.keys(APP_STATUS).map(k => [k, a.filter(x => x.status === k).length]).filter(([, n]) => n).map(([k, n]) => `${n} ${APP_STATUS[k][1].toLowerCase()}`).join(' · ');
  return box(`<div class="small muted" style="margin:4px 0 8px">${counts || 'No applications yet.'}</div>${list.length ? `<table><tr><th>Applicant</th><th>Applying as</th><th>Applied</th><th>Status</th><th></th></tr>
    ${list.map(x => { const [c, w] = APP_STATUS[x.status] || APP_STATUS.new; const id = esc(x.contact_id); return `<tr><td><b>${esc([x.first_name, x.last_name].filter(Boolean).join(' ') || x.email)}</b><div class="muted small">${esc(x.email)}${x.base_postcode ? ' · ' + esc(x.base_postcode) : ''}</div></td>
      <td class="small">${appWho(x)}${x.app_ref ? `<div class="muted small">${esc(x.app_ref)}</div>` : ''}</td><td class="small">${x.app_date || x.added ? new Date(x.app_date || x.added).toLocaleDateString('en-GB') : ''}</td><td><span class="b ${c}">${w}</span></td>
      <td style="text-align:right;white-space:nowrap">${x.already_added ? '<span class="muted small">In the portals</span>' : `<button class="sm" data-act="app-add" data-id="${id}">Approve &amp; add</button> ${x.status !== 'on_hold' ? `<button class="sm sec" data-act="app-st" data-st="on_hold" data-id="${id}">On hold</button> ` : ''}${x.status !== 'rejected' ? `<button class="sm sec" data-act="app-st" data-st="rejected" data-id="${id}">Reject</button>` : ''}${x.status !== 'new' ? ` <button class="sm sec" data-act="app-st" data-st="new" data-id="${id}">Back to new</button>` : ''}`}</td></tr>`; }).join('')}</table>` : '<div class="empty">Nothing waiting. Tick "Show approved and rejected" to see the rest.</div>'}
    <p class="muted small" style="margin:6px 0 0">Check NRCPD, DBS and insurance on the CRM contact first. <b>Approve &amp; add</b> fills the form below from the application; saving it marks the application approved. The status and a note go on their CRM contact. Rejecting doesn't email them.</p>`);
}
function appPicker() {
  const a = S.ui.apps;
  if (a === 'loading') return '<p class="small muted" style="margin:14px 0 0">Loading applications from the CRM…</p>';
  if (!a) return '';
  if (a.error) return `<p class="small muted" style="margin:14px 0 0">Couldn't load applications from the CRM (${esc(a.error)}). You can still type the details in.</p>`;
  if (!a.length) return '<p class="small muted" style="margin:14px 0 0">No applications in the CRM yet.</p>';
  const open = a.filter(x => x.status !== 'rejected' || (S.ui.pre && S.ui.pre.contact_id === x.contact_id));
  const opt = x => `<option value="${esc(x.contact_id)}"${x.already_added ? ' disabled' : ''}${S.ui.pre && S.ui.pre.contact_id === x.contact_id ? ' selected' : ''}>${esc([x.first_name, x.last_name].filter(Boolean).join(' '))} · ${appWho(x)}${x.status === 'on_hold' ? ' · on hold' : ''}${x.app_ref ? ' · ' + esc(x.app_ref) : ''}${x.app_date ? ' · ' + new Date(x.app_date).toLocaleDateString('en-GB') : ''}${x.already_added ? ' (already added)' : ''}</option>`;
  return `<label class="small" style="display:block;margin-top:14px"><b>Fill from an application</b> <span class="muted">— picks up their details, registration, DBS and insurance dates from the CRM</span><br>
    <select id="tn-app" data-change="tn-app" style="margin-top:6px;max-width:640px"><option value="">Choose an applicant…</option>${open.map(opt).join('')}</select></label>`;
}

// the matches for the chosen booking must be on screen: beside the list, or below it on a phone
function showMatch() {
  const m = root.querySelector('.match'); if (!m) return;
  const y = m.getBoundingClientRect().top;
  if (y < 60 || y > root.clientHeight - 200) m.scrollIntoView({ block: 'start' });
}
async function ACT(act, t) {
  if (act.startsWith('sup-')) return SUP_ACT(act, t);
  if (act === 'chg-seen') { await q(sb.from('booking_changes').update({ seen_at: new Date().toISOString(), seen_by: S.me?.id || null }).eq('id', t.dataset.id)); await load(); return flash('Marked as seen.'); }
  if (S.ui.nb && act !== 'nb-open') nbKeep();
  if (act.startsWith('nb-') || act === 'assign') return NB_ACT(act, t);
  if (S.ui.mb) mbKeep();
  if (act.startsWith('mb-')) return MB_ACT(act, t);
  if (act.startsWith('cal-')) return CAL_ACT(act, t);
  if (act.startsWith('ser-')) return SER_ACT(act, t);
  if (act.startsWith('pq-')) return PQ_ACT(act, t);
  if (act === 'msg-retry') { const m = (D0().messages || []).find(x => x.id === t.dataset.id); if (m && m.status === 'held' && !confirm(`Send this held message to ${m.to_name || m.to_email || m.to_phone || 'this person'} for real? Test mode held it, so it will reach a real inbox or phone.`)) return; const { error } = await sb.rpc('message_retry', { p_id: t.dataset.id }); if (error) return flash(error.message, true); await load(); return flash('Queued: it goes within 2 minutes.'); }
  if (act === 'msg-mode') {
    if (t.value === 'live' && !confirm('Send booking messages to everyone (clients, interpreters and CSWs)?')) { t.value = (D0().cfg.messages || {}).mode || 'test'; return; }
    const { error } = await sb.rpc('set_messages_settings', { p: { mode: t.value } }); if (error) return flash(error.message, true); await load(); return flash('Messages: ' + t.value + '.');
  }
  if (act === 'msg-rem-save') {
    const rem = root.querySelector('#msg-rem').value.split(/[,\s]+/).filter(Boolean).map(x => { const m = /^(\d+)\s*([dhm]?)$/i.exec(x); return m ? +m[1] * ({ d: 1440, h: 60, m: 1 }[(m[2] || 'h').toLowerCase()]) : NaN; });
    const days = root.querySelector('#msg-docdays').value.split(/[,\s]+/).filter(Boolean).map(Number);
    if (!rem.length || rem.some(n => !(n > 0 && n <= 43200))) return flash('Booking reminders: use times like 7d, 48h, 15m (up to 30 days).', true);
    if (days.some(n => !Number.isInteger(n) || n < 0 || n > 365)) return flash('Document reminders: whole days from 0 to 365.', true);
    const { error } = await sb.rpc('set_messages_settings', { p: { reminder_minutes: [...new Set(rem)].sort((a, b) => b - a), document_reminder_days: [...new Set(days)].sort((a, b) => b - a) } });
    if (error) return flash(error.message, true); await load(); return flash('Reminder times saved. New and changed bookings use them.');
  }
  if (act === 'msg-test-save') {
    const list = root.querySelector('#msg-test').value.split(/[,\s]+/).map(x => x.trim().toLowerCase()).filter(x => /^\S+@\S+\.\S+$/.test(x));
    const { error } = await sb.rpc('set_messages_settings', { p: { test_recipients: list } }); if (error) return flash(error.message, true); await load(); return flash('Test addresses saved.');
  }
  if (act === 'pay-pick') { const f = D0().funding.find(x => x.id === t.dataset.id); root.querySelector('#pay-holder').value = f.holder_id; const it = PRODUCT_FOR(f); if (it) { root.querySelector('#pay-item').value = it; root.querySelector('#pay-amount').value = D0().cfg.products[it].price; } return; }
  if (act === 'pay-item') { const pr = D0().cfg.products[t.value]; if (pr) root.querySelector('#pay-amount').value = pr.price; return; }
  if (act === 'pay-go') {
    const holder = root.querySelector('#pay-holder').value, item = root.querySelector('#pay-item').value, amount = root.querySelector('#pay-amount').value, ref = root.querySelector('#pay-ref').value.trim();
    if (!holder || !item) return flash('Choose who paid and what for.', 1);
    if (!confirm(`Record £${amount} for ${D0().cfg.products[item].label}? This adds minutes to their account.`)) return;
    const { data, error } = await sb.rpc('record_payment', { p: { person_id: holder, item, amount: Number(amount), payment_id: ref ? 'manual-' + ref : null, source: 'manual' } });
    if (error) return flash(error.message, 1);
    await sb.from('payment_events').insert({ source: 'manual', payment_id: ref || null, item, amount: Number(amount), outcome: data.duplicate ? 'duplicate' : 'ok', detail: data }).then(() => {}, () => {});
    await load(); return flash(data.duplicate ? 'Already recorded.' : `Recorded. ${data.funding_reference} is ${data.status}${data.minutes_remaining != null ? ', ' + data.minutes_remaining + ' min left' : ''}.`);
  }
  if (act === 'wf-open') {
    const p = D0().interpreters.find(x => x.id === t.dataset.id); if (!p) return;
    S.ui.wf = { id: p.id, tab: 'files' }; S.ui.teamNew = false; S.ui.editId = p.id; S.ui.pre = { ...p }; S.ui.rtw = []; draw();
    root.querySelector('#wf-card')?.focus({ preventScroll: true });
    try { await wfLoad(p.id); } catch (e) { if (S.ui.wf) S.ui.wf.error = 'The files could not be loaded. ' + (e.message || ''); }
    return draw();
  }
  if (act === 'wf-close') return wfClose();
  if (act === 'wf-tab') { S.ui.wf.tab = t.dataset.id; S.ui.wf.add = null; S.ui.wf.edit = false; return draw(); }
  if (act === 'wm-edit') { S.ui.wf.edit = !S.ui.wf.edit; return draw(); }
  if (act === 'wm-save') return wmSave(t);
  if (act === 'wf-add') { S.ui.wf.add = S.ui.wf.add ? null : { kind: 'cv' }; return draw(); }
  if (act === 'wf-kind') { S.ui.wf.add.kind = t.value; const f = root.querySelector('#wf-file'); draw(); const g = root.querySelector('#wf-file'); if (f && g && f.files.length) g.files = f.files; return; }
  if (act === 'wf-save') return wfSave(t);
  if (act === 'team-edit') {
    S.ui.wf = null;
    const p = D0().interpreters.find(x => x.id === t.dataset.id); if (!p) return;
    S.ui.teamNew = true; S.ui.editId = p.id; S.ui.appContact = null; S.ui.apps = null;
    S.ui.pre = { ...p, travel_radius: p.travel_radius_miles, services: p.services || [], specialisms: p.specialisms || [], professions: PROFS(p), csw_skills: p.csw_skills || [] };
    S.ui.rtw = []; await loadRtw(p.id).catch(() => {});
    draw(); root.querySelector('#tn-first')?.scrollIntoView({ block: 'center' }); return;
  }
  if (act === 'rtw-save') {
    const pid = S.ui.editId; if (!pid) return;
    const v = id => root.querySelector('#' + id)?.value.trim() || '';
    const f = root.querySelector('#rtw-file')?.files?.[0];
    if (!f) return flash('Attach a copy of the document or the online check.', true);
    if (f.size > 10 * 1024 * 1024) return flash('Files must be under 10 MB.', true);
    t.disabled = true;
    try {
      const path = `${S.user.id}/rtw-${pid}-${Date.now().toString(36)}-${f.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
      const { error: ue } = await sb.storage.from('compliance').upload(path, f); if (ue) throw ue;
      const { error } = await sb.rpc('record_right_to_work', { p: { person_id: pid, doc_type: v('rtw-type'), share_code: v('rtw-code'), checked_on: v('rtw-date'), expiry: v('rtw-exp'), note: v('rtw-note'), file_path: path, file_name: f.name } });
      if (error) throw error;
      await load(); const p = D0().interpreters.find(x => x.id === pid); if (p) S.ui.pre = { ...S.ui.pre, rtw_checked_on: p.rtw_checked_on, rtw_expiry: p.rtw_expiry };
      await loadRtw(pid); draw(); return flash('Right-to-work check recorded.');
    } catch (e) { t.disabled = false; return flash(e.message || String(e), true); }
  }
  if (act === 'doc-ok' || act === 'doc-no') {
    const doc = (D0().docs || []).find(x => x.id === t.dataset.id);
    if (act === 'doc-ok' && doc && doc.kind === 'rsli' && !confirm('Check the badge on the NRCPD register first. Accepting switches them from TSLI to RSLI, so they can be offered all types of work.')) return;
    const ok = act === 'doc-ok', note = ok ? null : prompt('Why is it being sent back? The interpreter sees this.');
    if (!ok && note === null) return;
    const { error } = await sb.rpc('decide_compliance_document', { p_doc: t.dataset.id, p_accept: ok, p_note: note });
    if (error) return flash(error.message, true);
    await load(); return flash(!ok ? 'Sent back to the interpreter.' : doc && doc.kind === 'rsli' ? 'Accepted. They\'re now an RSLI, and the change is recorded.' : doc && doc.kind === 'rtw' ? 'Accepted. Their right-to-work check is recorded.' : 'Accepted. The new date is on their record and in the CRM.');
  }
  if (act === 'apps-open') { S.ui.appsOpen = !S.ui.appsOpen; if (S.ui.appsOpen) await loadApps(); return draw(); }
  if (act === 'apps-all') { S.ui.appsAll = t.checked; return draw(); }
  if (act === 'app-st') {
    const x = Array.isArray(S.ui.apps) && S.ui.apps.find(y => y.contact_id === t.dataset.id); if (!x) return;
    const st = t.dataset.st, nm = [x.first_name, x.last_name].filter(Boolean).join(' ') || x.email;
    const note = st === 'new' ? '' : prompt(`${st === 'rejected' ? 'Reject' : 'Put on hold'}: ${nm}. Add a reason for the CRM note (optional). This doesn't email them.`, '');
    if (note === null) return;
    const { data, error } = await sb.functions.invoke('lsp-applicants', { body: { action: 'set_status', contact_id: x.contact_id, status: st, note } });
    if (error || data?.error) return flash((data && data.error) || error.message, true);
    x.status = st; draw(); return flash(`${nm}: ${APP_STATUS[st][1].toLowerCase()}. Noted on their CRM contact.`);
  }
  if (act === 'app-add') {
    S.ui.teamNew = true; S.ui.editId = null; draw();
    const sel = root.querySelector('#tn-app'); if (sel) { sel.value = t.dataset.id; await ACT('tn-app', sel); }
    root.querySelector('#tn-first')?.scrollIntoView({ block: 'center' }); return;
  }
  if (act === 'team-new') {
    S.ui.teamNew = S.ui.editId ? false : !S.ui.teamNew; S.ui.editId = null; S.ui.appContact = null; S.ui.pre = null; draw();
    if (S.ui.teamNew) {
      await loadApps();
      const keep = {}; root.querySelectorAll('[id^="tn-"]').forEach(x => { if (x.id !== 'tn-app') keep[x.id] = x.value; });
      draw(); Object.entries(keep).forEach(([k, v]) => { const x = root.querySelector('#' + k); if (x && v) x.value = v; });
    }
    return;
  }
  if (act === 'tn-app') {
    const a = Array.isArray(S.ui.apps) && S.ui.apps.find(x => x.contact_id === t.value);
    S.ui.pre = a ? { ...a, professions: a.professions || ['interpreter'], interpreter_level: a.interpreter_level || '' } : null; S.ui.appContact = a ? a.contact_id : null; draw(); if (!a) return;
    const gaps = [(a.professions || []).includes('interpreter') && !a.nrcpd_expiry && 'NRCPD', !a.dbs_expiry && 'DBS', !a.insurance_expiry && 'insurance', (a.professions || []).includes('interpreter') && !a.interpreter_level && 'RSLI/TSLI level'].filter(Boolean);
    return flash(`Filled from ${a.app_ref || 'the application'}. Check the details before saving${gaps.length ? ` — no ${gaps.join(', ')} date on the application` : ''}.`);
  }
  if (act === 'team-save') {
    const v = id => root.querySelector('#' + id)?.value.trim() || null;
    const email = (v('tn-email') || '').toLowerCase();
    if (!v('tn-first') || !/^\S+@\S+\.\S+$/.test(email)) return flash('First name and a valid email are needed.', true);
    const row = { roles: ['interpreter'], first_name: v('tn-first'), last_name: v('tn-last'), email, phone: v('tn-phone'), gender: v('tn-gender'),
      base_postcode: v('tn-postcode') ? v('tn-postcode').toUpperCase() : null, travel_radius_miles: v('tn-radius') ? Number(v('tn-radius')) : null,
      nrcpd_number: v('tn-nrcpd'), nrcpd_expiry: v('tn-nrcpd-exp'), dbs_expiry: v('tn-dbs'), insurance_expiry: v('tn-ins'), vat_number: v('tn-vat') ? v('tn-vat').toUpperCase().replace(/\s+/g, '') : null, ...(S.ui.appContact ? { ghl_contact_id: S.ui.appContact } : {}),
      services: [...root.querySelectorAll('.tn-svc:checked')].map(x => x.value), specialisms: [...root.querySelectorAll('.tn-spec:checked')].map(x => x.value),
      professions: [...root.querySelectorAll('.tn-prof:checked')].map(x => x.value), csw_level: v('tn-csw-level'), interpreter_level: v('tn-level') || null, csw_skills: [...root.querySelectorAll('.tn-cswskill:checked')].map(x => x.value) };
    if (!row.professions.length) return flash('Tick at least one: interpreter, CSW or note-taker.', true);
    if (S.ui.editId) {
      const { roles, ...upd } = row;
      await q(sb.from('people').update(upd).eq('id', S.ui.editId));
      S.ui.teamNew = false; S.ui.editId = null; S.ui.pre = null; await load(); return flash('Saved.');
    }
    const { data: existing } = await sb.from('people').select('id, roles').ilike('email', email).maybeSingle();
    if (existing) { await q(sb.from('people').update({ ...row, roles: [...new Set([...(existing.roles || []), 'interpreter'])] }).eq('id', existing.id)); }
    else await q(sb.from('people').insert(row));
    if (S.ui.appContact) { // adding someone from an application approves it (status tag + note on the CRM contact)
      const ap = Array.isArray(S.ui.apps) && S.ui.apps.find(y => y.contact_id === S.ui.appContact);
      try { await sb.functions.invoke('lsp-applicants', { body: { action: 'set_status', contact_id: S.ui.appContact, status: 'approved', note: 'Added to the portals' } }); if (ap) { ap.status = 'approved'; ap.already_added = true; } } catch (e) { /* the person is saved either way */ }
    }
    S.ui.teamNew = false; S.ui.pre = null; S.ui.appContact = null; await load(); return flash('Saved. They can now sign in to the professional portal.');
  }
  if (act === 'approve') {
    const { error } = await sb.rpc('approve_timesheet', { p_booking: t.dataset.id });
    if (error) return flash(error.message, true);
    await load(); return flash('Timesheet approved. Charge and pay added to the ledger.');
  }
  if (act === 'approve-ready') {
    const ids = S.data.bookings.filter(b => b.status === 'timesheet_in').map(b => b.id); let ok = 0, skipped = 0;
    for (const id of ids) { const { error } = await sb.rpc('approve_timesheet', { p_booking: id }); error ? skipped++ : ok++; }
    await load(); return flash(`${ok} approved${skipped ? `, ${skipped} left (waiting for the client or queried)` : ''}.`);
  }
  if (act === 'ts-reject') {
    S.ui.rejecting = t.dataset.id; return draw();
  }
  if (act === 'ts-reject-go') {
    const r = root.querySelector('#ts-rj-reason')?.value?.trim();
    if (!r) return flash('Say what needs changing.', true);
    const { error } = await sb.rpc('reject_timesheet', { p_ts: S.ui.rejecting, p_reason: r });
    if (error) return flash(error.message, true);
    S.ui.rejecting = null; await load(); return flash('Sent back to the interpreter.');
  }
  if (act === 'ts-resolve') {
    const note = prompt('How was the query resolved? (saved on the timesheet)') ;
    if (note === null) return;
    const { error } = await sb.rpc('resolve_timesheet', { p_ts: t.dataset.id, p_note: note });
    if (error) return flash(error.message, true);
    await load(); return flash('Marked resolved. You can approve it now.');
  }
  if (act === 'ts-reject-cancel') { S.ui.rejecting = null; return draw(); }
  if (act === 'ts-link') {
    const { data, error } = await sb.rpc('timesheet_confirm_link', { p_ts: t.dataset.id });
    if (error) return flash(error.message, true);
    const base = S.data.cfg?.portal_urls?.confirm_session || '';
    const link = base ? base + (base.includes('?') ? '&' : '?') + 't=' + data : data;
    try { await navigator.clipboard.writeText(link); flash(base ? 'Confirm link copied. Paste it into an email or text to the client.' : 'Confirm page not set up yet. Code copied: ' + data); }
    catch (e) { flash('Link: ' + link); }
    return;
  }
  if (act === 'sel') { S.ui.sel = t.dataset.id; S.ui.pick = {}; draw(); return showMatch(); }
  if (act === 'pick') { S.ui.pick[t.dataset.id] = t.checked; return draw(); }
  if (act === 'mg-approve') {
    const reason = (root.querySelector('#mg-reason')?.value || '').trim();
    if (reason.length < 5) return flash('Give a reason: it goes in the audit trail.', true);
    const { error } = await sb.rpc('approve_margin', { p_booking: S.ui.sel, p_reason: reason });
    if (error) return flash(error.message, true);
    await load(); return flash('Margin approved. You can send offers now.');
  }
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

// ---- booking messages (email / SMS / WhatsApp / push) ----
// ---- bookings clients changed themselves (public.amend_booking) ----
const CHG_LABEL = { time: 'date/time', length: 'length', service: 'in person/remote', place: 'address', link: 'video link', type: 'type', notes: 'notes', cancelled: 'Cancelled' };
const CHG_OUT = { cancelled: ['r', 'Cancelled'], updated: ['g', 'Interpreter kept'], reconfirm: ['a', 'Re-offered: waiting'], requeued: ['r', 'Needs new offers'] };
function changesCard(D) {
  const bk = id => D.bookings.find(b => b.id === id) || {};
  // a cancellation the team has since undone needs nothing doing
  const list = (D.changes || []).filter(c => !c.seen_at && !(c.outcome === 'cancelled' && bk(c.booking_id).id && bk(c.booking_id).status !== 'cancelled'));
  if (!list.length) return '';
  const pn = ids => (ids || []).map(id => { const p = D.interpreters.find(x => x.id === id); return p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : ''; }).filter(Boolean).join(', ');
  const bf = c => `${fdate(c.before.start_date)} ${esc(c.before.start_time || '')} · ${hmin(c.before.duration_minutes)} · ${esc(svc(c.before.service))}`;
  return `<div class="card" style="margin-top:16px;border-color:#004899"><h2>Changed or cancelled by clients <span class="muted small">(${list.length})</span></h2>
    <p class="muted small" style="margin-top:0">Clients can change or cancel their own bookings. Small changes keep the interpreter; date, time, place, type or longer sessions are re-offered to them, or put back in Bookings awaiting cover if they can't do it. If they cancel, check anyone under <b>Please tell</b> knows.</p>
    <table><tr><th>When changed</th><th>Booking</th><th>What changed</th><th>Was</th><th>Now</th><th>Outcome</th><th></th></tr>
    ${list.slice(0, 20).map(c => { const b = bk(c.booking_id), o = CHG_OUT[c.outcome] || ['', c.outcome]; return `<tr>
      <td class="small">${new Date(c.changed_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}<div class="muted">${esc(c.changed_by_name || '')}</div></td>
      <td><b>${esc(b.reference || '')}</b><div class="muted small">${esc(b.client_name || '')}</div></td>
      <td class="small">${(c.changes || []).map(x => esc(CHG_LABEL[x] || x)).join(', ')}${c.reason ? `<div class="muted">"${esc(c.reason)}"</div>` : ''}</td>
      <td class="small">${bf(c)}${c.before.interpreter_name ? `<div class="muted">${esc([c.before.interpreter_name, c.outcome === 'cancelled' && c.before.coworker_name].filter(Boolean).join(' + '))}</div>` : ''}</td>
      <td class="small">${c.outcome === 'cancelled' ? (c.after.sessions > 1 ? c.after.sessions + ' sessions' : '') : b.id ? when(b) + ' · ' + hmin(b.duration_minutes) + ' · ' + esc(svc(b.service)) : ''}<div>${b.status ? badge(b.status) : ''}</div></td>
      <td class="small"><span class="b ${o[0]}">${o[1]}</span>${(c.reoffered || []).length ? `<div class="muted">Re-offered: ${esc(pn(c.reoffered))}</div>` : ''}${(c.released || []).length ? `<div class="muted">${c.outcome === 'cancelled' ? 'Message queued to' : 'Released'}: ${esc(pn(c.released))}</div>` : ''}${c.outcome === 'cancelled' && (c.after.tell || []).length ? `<div><b>Please tell: ${esc(pn(c.after.tell))}</b></div>` : ''}</td>
      <td style="text-align:right"><button class="sm sec" data-act="chg-seen" data-id="${c.id}">Got it</button></td></tr>`; }).join('')}</table></div>`;
}

const MSG_KIND = { requested: 'Request received', confirmed: 'Confirmed', amended: 'Changed', cancelled: 'Cancelled', reminder: 'Reminder', document: 'Document expiry' };
const MSG_DOC = { nrcpd: 'NRCPD', dbs: 'DBS', insurance: 'Insurance' };
// minutes before a booking <-> "7d, 48h, 15m"
const minsLabel = n => n % 1440 === 0 && n >= 2880 ? n / 1440 + 'd' : n % 60 === 0 ? n / 60 + 'h' : n + 'm';
const remList = M => M.reminder_minutes || (M.reminder_hours || [24, 2]).map(h => h * 60);
const remKind = m => { const n = m.minutes_before ?? (m.hours_before ?? 0) * 60; return n < 60 ? 'Join now (' + n + 'm)' : 'Reminder (' + minsLabel(n) + ')'; };
const docKind = m => (MSG_DOC[m.detail?.doc] || 'Document') + (m.detail?.days ? ` expires in ${m.detail.days}d` : ' expired');
const VIA = { email: 'Email', sms: 'Text', whatsapp: 'WhatsApp', push: 'App' };
function messagesCard(D) {
  const M = D.cfg.messages || {}, list = D.messages || [], mode = M.mode || 'test';
  const bad = list.filter(m => ['failed', 'held'].includes(m.status)), sent = list.filter(m => m.status === 'sent'), next = list.filter(m => m.status === 'scheduled').sort((a, b) => new Date(a.send_at) - new Date(b.send_at)).slice(0, 8);
  const ref = id => (D.bookings.find(b => b.id === id) || {}).reference || '';
  const row = m => `<tr><td class="small">${new Date(m.sent_at || m.send_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td><td><b>${esc(m.to_name || m.to_email || m.to_phone || '')}</b><div class="muted small">${esc(label(m.role))}${m.booking_id ? ' · ' + esc(ref(m.booking_id)) : ''}</div></td>
    <td class="small">${esc(m.kind === 'reminder' ? remKind(m) : m.kind === 'document' ? docKind(m) : MSG_KIND[m.kind] || m.kind)}</td><td class="small">${(m.sent_via || []).map(v => VIA[v] || v).join(' + ') || ''}${m.error && m.status !== 'sent' ? `<div class="muted small">${esc(m.error.slice(0, 160))}</div>` : ''}</td>
    <td style="text-align:right">${m.status === 'failed' ? `<button class="sm" data-act="msg-retry" data-id="${m.id}">Send again</button>` : m.status === 'held' ? `<button class="sm sec" data-act="msg-retry" data-id="${m.id}">Send anyway</button>` : badge(m.status === 'scheduled' ? 'requested' : 'confirmed')}</td></tr>`;
  return `<div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Booking messages</h2>
    <label class="small">Sending: <select data-change="msg-mode">${[['live', 'Live: everyone'], ['test', 'Test: only test addresses'], ['off', 'Off']].map(([v, l]) => `<option value="${v}" ${mode === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
    ${mode !== 'live' ? `<div class="msg small" style="margin-top:8px">${mode === 'test' ? `Test mode: only ${esc((M.test_recipients || []).join(', ') || 'nobody')} receive messages. Everyone else's are held below.` : 'Messages are switched off.'} <span class="muted">Test addresses:</span> <input id="msg-test" value="${esc((M.test_recipients || []).join(', '))}" style="width:260px"> <button class="sm sec" data-act="msg-test-save">Save</button></div>` : ''}
    <p class="muted small">Sent by each person's choice of email, text or WhatsApp, falling back to text then email if one fails, plus the app. ${sent.length} sent in the last 14 days.</p>
    <div class="row small" style="gap:14px;flex-wrap:wrap;margin:4px 0 8px"><label>Booking reminders before the start <input id="msg-rem" value="${esc(remList(M).map(minsLabel).join(', '))}" style="width:130px"></label>
      <label>Document reminders, days before expiry <input id="msg-docdays" value="${esc((M.document_reminder_days || [60, 30, 7, 0]).join(', '))}" style="width:110px"></label>
      <button class="sm sec" data-act="msg-rem-save">Save</button></div>
    <p class="muted small" style="margin-top:0">Booking reminders use d, h or m (7d = a week, 15m = join now, remote sessions only). Document reminders go to interpreters and CSWs about their NRCPD, DBS and insurance at 9am; 0 = the day it expires.</p>
    ${bad.length ? `<h3 class="small" style="margin:10px 0 4px">Not delivered or held (${bad.length})</h3><table>${bad.slice(0, 30).map(row).join('')}</table>` : '<p class="small"><span class="b g">All delivered</span></p>'}
    ${next.length ? `<h3 class="small" style="margin:14px 0 4px">Coming up</h3><table>${next.map(row).join('')}</table>` : ''}
    ${sent.length ? `<details style="margin-top:10px"><summary class="small">Recently sent</summary><table>${sent.slice(0, 30).map(row).join('')}</table></details>` : ''}</div>`;
}

// ---- payments (minutes packs / Home plans) ----
const D0 = () => S.data;
const PRODUCT_FOR = f => { const P = D0().cfg.products || {}; return Object.keys(P).find(k => f.funding_type === 'prepaid_credit' ? P[k].kind === 'pack' && P[k].minutes === f.minutes_allowance : f.funding_type === 'subscription' && P[k].kind === 'plan' && (f.notes || '').includes(P[k].label)) || null; };
function paymentsCard(D) {
  const P = D.cfg.products || {};
  const waiting = D.funding.filter(f => f.status === 'pending' && ['prepaid_credit', 'subscription'].includes(f.funding_type));
  const holders = [...new Map(D.funding.filter(f => f.holder_id).map(f => [f.holder_id, f.holder_name || f.reference])).entries()].sort((a, b) => String(a[1]).localeCompare(b[1]));
  const unset = Object.values(P).filter(x => x.kind === 'plan' && x.minutes == null).map(x => x.label);
  return `<div class="card" style="margin-top:16px"><h2>Payments &amp; minutes</h2>
  <div class="grid g2"><div>
    <h3 class="small" style="margin:0 0 6px">Waiting for payment</h3>
    ${waiting.length ? `<table>${waiting.map(f => `<tr><td><b>${esc(f.holder_name || '')}</b><div class="muted small">${esc(f.reference)} · ${f.funding_type === 'subscription' ? 'Home plan' : (f.minutes_allowance || '?') + ' min pack'} · signed up ${new Date(f.created_at).toLocaleDateString('en-GB')}</div></td><td><button class="sm sec" data-act="pay-pick" data-id="${f.id}">Record payment</button></td></tr>`).join('')}</table>` : '<div class="empty">No one waiting to pay.</div>'}
    <h3 class="small" style="margin:14px 0 6px">Latest payments</h3>
    ${D.payments.length ? `<table>${D.payments.map(e => `<tr><td class="small">${new Date(e.received_at).toLocaleDateString('en-GB')}</td><td class="small">${esc(e.email || (e.detail && e.detail.funding_reference) || '')}<div class="muted">${esc((P[e.item] || {}).label || e.item || '')} · ${esc(e.source === 'ghl' ? 'CRM' : e.source)}</div></td><td class="small">${gbp(e.amount)}</td><td>${badge(e.outcome === 'ok' ? 'paid' : e.outcome === 'duplicate' ? 'sent' : 'cancelled').replace('Sent', 'Duplicate').replace('Cancelled', 'Error')}</td></tr>`).join('')}</table>` : '<div class="empty">No payments yet.</div>'}
  </div><div>
    <h3 class="small" style="margin:0 0 6px">Record a payment</h3>
    <p class="muted small" style="margin-top:0">Card payments in CRM arrive automatically. Use this for bank transfers or anything the webhook missed.</p>
    <select id="pay-holder" style="width:100%;margin-bottom:8px"><option value="">Who paid?</option>${holders.map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('')}</select>
    <div class="row"><select id="pay-item" data-change="pay-item" style="flex:1"><option value="">What for?</option>${Object.entries(P).map(([k, x]) => `<option value="${k}">${esc(x.label)}${x.kind === 'plan' ? ' plan' : ''} · £${x.price}</option>`).join('')}</select>
    <input id="pay-amount" type="number" step="0.01" placeholder="£" style="width:90px"></div>
    <div class="row" style="margin-top:8px"><input id="pay-ref" placeholder="Payment reference (stops double entry)" style="flex:1"><button data-act="pay-go">Record</button></div>
    ${unset.length ? `<p class="small" style="margin-top:10px"><span class="b a">Note</span> Monthly minutes not set yet for ${esc(unset.join(', '))}. Payments still activate the plan; minutes are added once set.</p>` : ''}
  </div></div></div>`;
}

// ---- New booking (phone / email bookings) and Assign now ----
const NB_LEN = [[30, '30 min'], [60, '1 hour'], [90, '1.5 hours'], [120, '2 hours'], [150, '2.5 hours'], [180, '3 hours'], [240, '4 hours'], [300, '5 hours'], [360, '6 hours'], [420, '7 hours'], [480, '8 hours']];
const nv = k => (S.ui.nb && S.ui.nb.vals && S.ui.nb.vals[k] != null ? S.ui.nb.vals[k] : '');
function nbKeep() { const N = S.ui.nb; if (!N) return; N.vals = N.vals || {}; root.querySelectorAll('#nb-card [id^="nb-"]').forEach(x => { if ('value' in x && x.tagName !== 'DATALIST') N.vals[x.id] = x.value; }); }
const nbPerson = p => [p.first_name, p.last_name].filter(Boolean).join(' ');
const nbKey = p => `${nbPerson(p) || '(no name)'} · ${p.email || p.phone || 'no contact'}`;
function nbClient() { const N = S.ui.nb; return Array.isArray(N.clients) ? N.clients.find(p => nbKey(p) === nv('nb-client')) : null; }
function nbMore(c) { // staff-only extras about this client (person_details)
  const m = (S.ui.nb.more || []).find(x => x.person_id === c.id); if (!m) return '';
  return [['Job', m.job_title], ['Workplace', m.workplace_address], ["Manager's phone", m.manager_phone], ['Second manager', m.second_manager]].filter(x => x[1]).map(([l, v]) => `<div class="muted">${l}: ${esc(v)}</div>`).join('');
}
function nbDraft() {
  const date = nv('nb-date'), time = nv('nb-time');
  return { id: 'new', service: nv('nb-service') || 'remote', support_type: nv('nb-support') || 'interpreter', appointment_type: nv('nb-appt') || 'other', booking_purpose: (PURPOSES[nv('nb-appt') || 'other'] || []).some(x => x[0] === nv('nb-purpose')) ? nv('nb-purpose') : null,
    start_date: date || null, start_time: time || null, starts_at: date && /^\d{1,2}:\d{2}$/.test(time) ? new Date(date + 'T' + time.padStart(5, '0')).toISOString() : null,
    duration_minutes: Number(nv('nb-len') || 60), interpreter_preference: nv('nb-pref') || 'any', preferred_interpreter: null };
}
function nbCard(D) {
  const N = S.ui.nb, span2 = window.innerWidth < 700 ? '1/-1' : 'span 2'; // a phone has one column
  if (N.clients === 'loading') return '<div class="card" id="nb-card" style="margin-top:16px"><p class="muted">Loading clients…</p></div>';
  const c = nbClient(), b = nbDraft(), f3 = 'display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin:8px 0 14px';
  const sel = (id, opts, cur) => `<select id="${id}" data-change="nb-recalc">${opts.map(([v, l]) => `<option value="${v}" ${String(cur) === String(v) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  const fund = c ? D.funding.filter(x => x.holder_id === c.id || (c.organisation_id && x.organisation_id === c.organisation_id)) : [];
  const fundDefault = nv('nb-funding');
  const r = rank(b, D);
  const whoOpts = [['', 'Not yet: leave it in Bookings awaiting cover to send offers']].concat(r.map(m => [m.p.id, `${m.name}${m.blocked ? ' (' + m.blocked + ')' : ' · score ' + m.score + (m.warn ? ' · gender not on file, check first' : '')}`, m.blocked]));
  const cur = nv('nb-who');
  return `<div class="card" id="nb-card" style="margin-top:16px">
    <div class="row" style="justify-content:space-between"><h2 style="margin:0">${N.copy ? 'Copy of ' + esc(N.copy.reference) : 'New booking'}</h2><button class="sm sec" data-act="nb-close">Cancel</button></div>
    <p class="muted small" style="margin:4px 0 0">For bookings taken by phone or email. It gets a CBSL reference, goes to the CRM, and the client gets the usual messages.</p>
    ${N.copy ? `<div class="msg small">Everything is copied except the date, time, interpreter and team notes${N.copy.interpreter_name ? `. Last time: ${esc([N.copy.interpreter_name, N.copy.coworker_name].filter(Boolean).join(' and '))}` : ''}. Check the details, then add the new date and time.</div>` : ''}
    <h3 style="font-size:14px;margin:14px 0 0">Who is it for?</h3>
    <div style="${f3}">
      <label class="small" style="grid-column:1/-1">Client on file<br><input id="nb-client" list="nb-clients" data-change="nb-recalc" placeholder="Start typing a name or email, or leave empty for a new caller" value="${esc(nv('nb-client'))}" style="width:100%;max-width:560px">
        <datalist id="nb-clients">${(N.clients || []).map(p => `<option value="${esc(nbKey(p))}">${esc(p.organisation || '')}</option>`).join('')}</datalist></label>
      ${c ? `<div class="small" style="grid-column:1/-1"><span class="b g">On file</span> ${esc(nbPerson(c))} · ${esc(c.email || '')}${c.phone ? ' · ' + esc(c.phone) : ''}${c.organisation ? ' · ' + esc(c.organisation) : ''}${nbMore(c)}</div>`
        : `<input id="nb-first" placeholder="First name (new caller)" value="${esc(nv('nb-first'))}"><input id="nb-last" placeholder="Last name" value="${esc(nv('nb-last'))}">
           <input id="nb-email" type="email" placeholder="Email" value="${esc(nv('nb-email'))}"><input id="nb-phone" type="tel" placeholder="Mobile" value="${esc(nv('nb-phone'))}">
           <input id="nb-org" placeholder="Organisation (optional)" value="${esc(nv('nb-org'))}">
           ${sel('nb-contact', [['email', 'Messages by email'], ['sms', 'Messages by text'], ['whatsapp', 'Messages by WhatsApp']], nv('nb-contact') || 'email')}`}
      <label class="small">Funding<br>${sel('nb-funding', [['', c ? (fund.length ? 'None: self-pay or sort out later' : 'No funding on file (self-pay)') : 'New caller: no funding yet']].concat(fund.map(x => [x.id, `${x.reference} · ${label(x.funding_type)} · ${label(x.status)}`])), fundDefault)}</label>
      <label class="small">Deaf person, if not the client<br><input id="nb-deaf" placeholder="Name" value="${esc(nv('nb-deaf'))}"></label>
      <label class="small">PO number (optional)<br><input id="nb-po" value="${esc(nv('nb-po'))}"></label>
    </div>
    <h3 style="font-size:14px;margin:6px 0 0">The session</h3>
    <div style="${f3}">
      <label class="small">Support<br>${sel('nb-support', SUPPORT, b.support_type)}</label>
      <label class="small">Where<br>${sel('nb-service', [['remote', 'Remote (video)'], ['onsite', 'In person']], b.service)}</label>
      <label class="small">Type<br>${sel('nb-appt', APPTS.map(v => [v, label(v)]), b.appointment_type)}</label>
      <label class="small">What kind<br>${sel('nb-purpose', [['', 'Choose…']].concat(PURPOSES[b.appointment_type] || PURPOSES.other), b.booking_purpose || '')}</label>
      <label class="small" style="grid-column:${span2}">Summary (one line)<br><input id="nb-summary" maxlength="200" placeholder="e.g. Team meeting about the new rota" value="${esc(nv('nb-summary'))}" style="width:100%"></label>
      <label class="small">Date<br><input id="nb-date" type="date" data-change="nb-recalc" value="${esc(nv('nb-date'))}"></label>
      <label class="small">Start time<br><input id="nb-time" type="time" step="300" data-change="nb-recalc" value="${esc(nv('nb-time'))}"></label>
      <label class="small">Length<br>${sel('nb-len', NB_LEN.some(x => x[0] === b.duration_minutes) ? NB_LEN : [...NB_LEN, [b.duration_minutes, hmin(b.duration_minutes)]].sort((x, y) => x[0] - y[0]), b.duration_minutes)}</label>
      <label class="small">Interpreters needed<br>${sel('nb-needed', [[1, 'One'], [2, 'Two (co-worked)']], nv('nb-needed') || (b.support_type === 'interpreter' && Number(b.duration_minutes) > 60 ? 2 : 1))}</label>
      <label class="small">Preference<br>${sel('nb-pref', [['any', 'No preference'], ['female', 'Female'], ['male', 'Male']], b.interpreter_preference)}</label>
      ${b.service === 'onsite' ? `<input id="nb-address" placeholder="Address" value="${esc(nv('nb-address'))}"><input id="nb-town" placeholder="Town" value="${esc(nv('nb-town'))}"><input id="nb-postcode" placeholder="Postcode" value="${esc(nv('nb-postcode'))}"><input id="nb-askfor" placeholder="Ask for (on arrival)" value="${esc(nv('nb-askfor'))}">`
        : `<label class="small">Platform<br>${sel('nb-platform', [['clickbsl_video', 'ClickBSL video'], ['zoom', 'Zoom'], ['teams', 'Microsoft Teams'], ['google_meet', 'Google Meet'], ['phone', 'Phone call']], nv('nb-platform') || 'clickbsl_video')}</label><label class="small" style="grid-column:${span2}">Meeting link (if they have one)<br><input id="nb-link" value="${esc(nv('nb-link'))}" style="width:100%"></label>`}
      <label class="small" style="grid-column:1/-1">Notes for the team and interpreter<br><textarea id="nb-notes">${esc(nv('nb-notes'))}</textarea></label>
      <label class="small">Repeats<br>${sel('nb-repeat', [['once', 'Just this once'], ['weekly', 'Every week'], ['fortnightly', 'Every two weeks'], ['monthly', 'Every month']], nv('nb-repeat') || 'once')}</label>
      ${(nv('nb-repeat') || 'once') !== 'once' ? `<label class="small">Until<br>${sel('nb-until', [['count', 'A number of sessions'], ['date', 'A date'], ['ongoing', 'Until cancelled']], nv('nb-until') || 'count')}</label>
        ${(nv('nb-until') || 'count') === 'count' ? `<label class="small">Sessions in total<br><input id="nb-count" type="number" min="2" max="104" value="${esc(nv('nb-count') || '6')}"></label>`
          : (nv('nb-until') || 'count') === 'date' ? `<label class="small">Last date<br><input id="nb-untildate" type="date" value="${esc(nv('nb-untildate'))}"></label>` : '<div class="small muted" style="align-self:end">Sessions are kept booked 12 weeks ahead, until someone cancels the rest.</div>'}` : ''}
    </div>
    <h3 style="font-size:14px;margin:6px 0 0">Interpreter</h3>
    <div style="${f3}">
      <label class="small" style="grid-column:1/-1">Assign now (only if they've already agreed)<br><select id="nb-who" data-change="nb-recalc" style="max-width:560px">${whoOpts.map(([v, l, bl]) => `<option value="${v}" ${bl ? 'disabled' : ''} ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      ${cur ? `<label class="small" style="grid-column:1/-1">How they agreed (kept on the record)<br><input id="nb-note" placeholder="e.g. rang Sam, she said yes" value="${esc(nv('nb-note'))}" style="width:100%;max-width:560px"></label>` : ''}
    </div>
    ${!b.starts_at ? '<p class="muted small">Add the date and start time to see who is free.</p>' : ''}
    ${nbProposalRow(D, c)}
    <div class="row"><button class="mag" data-act="nb-save" ${N.busy ? 'disabled' : ''}>${N.busy ? 'Saving…' : cur ? 'Create and confirm' : 'Create booking'}</button>
      <span class="muted small">${cur ? 'The booking is confirmed now. The client and the interpreter both get a confirmation.' : 'It goes into Bookings awaiting cover, and the client gets a "request received" message.'}</span></div>
  </div>`;
}
function nbPayload(c, b, who) {
  return { client_id: c ? c.id : null, first_name: nv('nb-first'), last_name: nv('nb-last'), email: nv('nb-email'), phone: nv('nb-phone'), organisation: nv('nb-org'), contact_preference: c ? null : nv('nb-contact'),
      funding_id: c ? nv('nb-funding') || null : null,
      deaf_person_name: nv('nb-deaf'), po_number: nv('nb-po'), support_type: b.support_type, service: b.service, appointment_type: b.appointment_type, booking_purpose: b.booking_purpose, summary: nv('nb-summary'),
      start_date: b.start_date, start_time: b.start_time, duration_minutes: b.duration_minutes, interpreters_needed: Number(nv('nb-needed') || 1), interpreter_preference: b.interpreter_preference,
      address: nv('nb-address'), town: nv('nb-town'), postcode: nv('nb-postcode'), ask_for: nv('nb-askfor'), platform: b.service === 'remote' ? nv('nb-platform') || 'clickbsl_video' : null, meeting_link: nv('nb-link'),
      notes: nv('nb-notes'), interpreter_id: who || null, assign_note: nv('nb-note') };
}
async function NB_ACT(act, t) {
  if (act === 'nb-open') {
    if (S.ui.nb) { S.ui.nb = null; return draw(); }
    S.ui.nb = { clients: 'loading', vals: {} }; draw();
    const { data, error } = await sb.from('people').select('id,first_name,last_name,email,phone,organisation,organisation_id,contact_preference,roles').overlaps('roles', ['client', 'booker']).order('first_name').limit(5000);
    if (!S.ui.nb) return;
    S.ui.nb.clients = error ? [] : data || [];
    S.ui.nb.more = await sb.from('person_details').select('person_id,job_title,workplace_address,manager_phone,second_manager').then(r => r.error ? [] : r.data || []);
    if (!S.ui.nb) return;
    if (error) flash("Couldn't load clients: " + error.message, true);
    draw(); root.querySelector('#nb-client')?.focus(); return;
  }
  if (act === 'nb-copy') {
    const b = D0().bookings.find(x => x.id === t.dataset.id); if (!b) return;
    S.ui.nb = null; S.ui.mb = null; await NB_ACT('nb-open'); if (!S.ui.nb) return;
    const N = S.ui.nb, c = (N.clients || []).find(p => p.id === b.client_id), [first, ...last] = String(b.client_name || '').split(' ');
    // imported bookings carry old billing notes, which mustn't be copied into notes the interpreter sees
    const notes = /PS charged|Imported from/i.test(b.notes || '') ? '' : b.notes;
    const fund = c && D0().funding.find(x => x.id === b.funding_id && ['active', 'low'].includes(x.status));
    N.copy = b;
    N.vals = Object.fromEntries(Object.entries({ client: c ? nbKey(c) : '', first: c ? '' : first, last: c ? '' : last.join(' '), email: c ? '' : b.client_email, phone: c ? '' : b.client_phone, org: c ? '' : b.organisation,
      funding: fund ? fund.id : '', deaf: b.deaf_person_name, po: b.po_number, support: b.support_type, service: b.service === 'onsite' ? 'onsite' : 'remote', appt: APPTS.includes(b.appointment_type) ? b.appointment_type : 'other', purpose: b.booking_purpose, summary: b.summary,
      len: b.duration_minutes || 60, needed: b.interpreters_needed || 1, pref: ['female', 'male'].includes(b.interpreter_preference) ? b.interpreter_preference : 'any',
      address: b.address, town: b.town, postcode: b.postcode, askfor: b.ask_for, platform: b.platform, link: b.meeting_link, notes }).map(([k, v]) => ['nb-' + k, v == null ? '' : String(v)]));
    draw(); root.querySelector('#nb-card')?.scrollIntoView({ block: 'start' }); root.querySelector('#nb-date')?.focus({ preventScroll: true }); return;
  }
  if (act === 'nb-close') { S.ui.nb = null; return draw(); }
  if (act === 'nb-recalc') {
    if (t.id === 'nb-client') { const c = nbClient(), D = D0(); S.ui.nb.vals['nb-funding'] = c ? (D.funding.find(x => (x.holder_id === c.id || (c.organisation_id && x.organisation_id === c.organisation_id)) && ['active', 'low'].includes(x.status)) || {}).id || '' : ''; }
    if (t.id !== 'nb-who' && t.id !== 'nb-funding' && S.ui.nb.vals['nb-who']) { const m = rank(nbDraft(), D0()).find(x => x.p.id === S.ui.nb.vals['nb-who']); if (!m || m.blocked) S.ui.nb.vals['nb-who'] = ''; }
    return draw();
  }
  if (act === 'nb-save') {
    const N = S.ui.nb, c = nbClient(), b = nbDraft();
    if (!c && !nv('nb-first')) return flash("Choose a client on file, or type the new caller's first name.", true);
    if (!c && !nv('nb-email') && !nv('nb-phone')) return flash('Add an email or mobile for the new caller, for the confirmation.', true);
    if (!b.start_date || !b.start_time) return flash('Add the date and start time.', true);
    if (!b.booking_purpose) return flash('Choose what kind of booking it is (next to Type).', true);
    if (b.service === 'onsite' && !nv('nb-postcode') && !nv('nb-address')) return flash('Add the address for an in-person booking.', true);
    const who = nv('nb-who'), whoName = who ? (rank(b, D0()).find(x => x.p.id === who) || {}).name : '';
    const rpt = nv('nb-repeat') || 'once', untilKind = nv('nb-until') || 'count';
    const rCount = rpt !== 'once' && untilKind === 'count' ? Number(nv('nb-count') || 0) : null, rUntil = rpt !== 'once' && untilKind === 'date' ? nv('nb-untildate') || null : null;
    if (rpt !== 'once' && untilKind === 'count' && !(rCount >= 2)) return flash('A repeating booking needs at least 2 sessions.', true);
    if (rpt !== 'once' && untilKind === 'date' && (!rUntil || rUntil <= b.start_date)) return flash('Add a last date after the first session.', true);
    if (who && !confirm(`Book ${whoName} now${rpt !== 'once' ? ' for every session' : ''}? Only do this if they have agreed. The client and ${whoName} will both get a confirmation.`)) return;
    const p = nbPayload(c, b, who);
    N.busy = true; draw();
    const { data, error } = await sb.rpc('staff_create_booking', { p });
    if (!S.ui.nb) return;
    S.ui.nb.busy = false;
    if (error) { draw(); return flash(error.message, true); }
    S.ui.nb = null;
    let serMsg = '';
    if (rpt !== 'once') {
      const sr = await sb.rpc('start_series', { p_booking: data.id, p_repeats: rpt, p_until: rUntil, p_count: rCount });
      if (sr.error) serMsg = ` It couldn't be made to repeat: ${sr.error.message}.`;
      else {
        serMsg = ` ${sr.data.sessions} sessions booked${sr.data.status === 'active' ? ' so far (more are added as the weeks go by)' : ''}.${sr.data.stopped_reason ? ' ' + sr.data.stopped_reason + '.' : ''}`;
        if (who && data.status === 'confirmed') {
          const ar = await sb.rpc('staff_assign_series', { p_booking: data.id, p_person: who, p_note: nv('nb-note') || null });
          if (!ar.error && ar.data.skipped.length) serMsg += ` ${whoName} couldn't be booked on ${ar.data.skipped.map(x => x.reference).join(', ')}: they're in Bookings awaiting cover.`;
        }
      }
    }
    if (data.status !== 'confirmed') { S.ui.sel = data.id; S.ui.tab = ''; }
    await load();
    if (data.assign_error) return flash(`${data.reference} created, but ${whoName || 'the interpreter'} couldn't be assigned: ${data.assign_error}. It's in Bookings awaiting cover.${serMsg}`, true);
    return flash((data.status === 'confirmed' ? `${data.reference} booked and confirmed with ${whoName}.` : `${data.reference} created. ${who ? 'It still needs a co-worker' : 'Pick interpreters on the right to send offers'}.`) + serMsg);
  }
  if (act === 'nb-proposal') {
    const N = S.ui.nb, c = nbClient(), b = nbDraft();
    if (!c && !nv('nb-first')) return flash("Choose a client on file, or type the new customer's first name.", true);
    if (!c && !nv('nb-email')) return flash("Add the new customer's email: the CRM proposal is matched to them by email.", true);
    if (!b.start_date || !b.start_time) return flash('Add the date and start time.', true);
    if (b.service === 'onsite' && !nv('nb-postcode') && !nv('nb-address')) return flash('Add the address for an in-person session.', true);
    const p = Object.assign(nbPayload(c, b, null), { proposal_id: nv('nb-pq') || null, valid_until: nv('nb-pq-valid') || null });
    N.busy = true; draw();
    const { data, error } = await sb.rpc('staff_save_proposal', { p });
    if (!S.ui.nb) return;
    S.ui.nb.busy = false;
    if (error) { draw(); return flash(error.message, true); }
    // keep the client and session details so the next session can be added quickly
    S.ui.nb.vals['nb-pq'] = data.id; S.ui.nb.vals['nb-date'] = ''; S.ui.nb.vals['nb-time'] = '';
    await load();
    const n = (data.sessions || []).length;
    return flash(`Saved to proposal ${data.reference} (${n} session${n === 1 ? '' : 's'}). Add another date, or close the form. It's under Proposals on the Bookings tab. Nothing is booked until the proposal is accepted.`);
  }
  if (act === 'assign') {
    const b = D0().bookings.find(x => x.id === S.ui.sel), m = b && rank(b, D0()).find(x => x.p.id === t.dataset.id);
    if (!b || !m) return;
    const note = prompt(`Book ${m.name} on ${b.reference} now, with no offer? Only do this if they have agreed: they and the client will get a confirmation.\n\nHow did they agree? (kept on the record)`, 'Agreed by phone');
    if (note === null) return;
    const { error } = await sb.rpc('staff_assign', { p_booking: b.id, p_person: m.p.id, p_note: note });
    if (error) return flash(error.message, true);
    S.ui.pick = {}; await load();
    return flash(`${m.name} is booked on ${b.reference}.`);
  }
}

// ---------- Help & support: live BSL calls, messages and feedback from clients ----------
async function loadSupport() {
  const sel = '*, person:people!support_requests_person_id_fkey(first_name,last_name,email,phone,contact_preference,organisation), booking:bookings(reference,start_date,start_time,interpreter_name,service)';
  const [open, feedback, agentRows, cfgRow, online] = await Promise.all([
    sb.from('support_requests').select(sel).in('status', ['new', 'waiting', 'answered', 'in_progress']).neq('kind', 'feedback').order('created_at').then(r => r.data || [], () => []),
    sb.from('support_requests').select(sel).eq('kind', 'feedback').gte('created_at', new Date(Date.now() - 90 * 864e5).toISOString()).order('created_at', { ascending: false }).limit(100).then(r => r.data || [], () => []),
    sb.from('support_agents').select('*').then(r => r.data || [], () => []),
    sb.from('app_settings').select('value').eq('key', 'support').maybeSingle().then(r => (r.data && r.data.value) || {}, () => ({})),
    sb.rpc('support_online').then(r => r.data || [], () => []),
  ]);
  const paths = [...open, ...feedback].map(r => r.video_path).filter(Boolean);
  const videoUrls = {};
  if (paths.length) { const { data } = await sb.storage.from('bsl-videos').createSignedUrls(paths, 3600); (data || []).forEach(u => { if (u.signedUrl) videoUrls[u.path] = u.signedUrl; }); }
  const me = agentRows.find(a => a.person_id === S.me.id) || null;
  return { open, feedback, me, cfg: cfgRow, online, videoUrls };
}
const supName = r => r.person ? [r.person.first_name, r.person.last_name].filter(Boolean).join(' ') || r.person.email : 'Client';
const ago = d => { const m = Math.round((Date.now() - new Date(d)) / 6e4); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + 'h ago' : new Date(d).toLocaleDateString('en-GB'); };

function supportStaffCard(D) {
  const X = D.sup; if (!X) return '';
  const me = X.me || { online: false, topics: supTopics(X.cfg).map(t => t.key) };
  const live = me.online && me.last_seen && Date.now() - new Date(me.last_seen) < 3 * 6e4;
  const waiting = X.open.filter(r => r.kind === 'live_call' && r.status === 'waiting');
  const msgs = X.open.filter(r => r.kind === 'message' || (r.kind === 'live_call' && r.status !== 'waiting'));
  const newFb = X.feedback.filter(r => r.status === 'new');
  const avg = X.feedback.length ? (X.feedback.reduce((s, r) => s + (r.rating || 0), 0) / X.feedback.length) : 0;
  const contact = r => r.person ? `<div class="muted small">${esc(r.person.email || '')}${r.person.phone ? ' · ' + esc(r.person.phone) : ''}${r.person.organisation ? ' · ' + esc(r.person.organisation) : ''}</div>` : '';
  const video = r => r.video_path ? (X.videoUrls[r.video_path] ? `<video src="${esc(X.videoUrls[r.video_path])}" controls playsinline preload="metadata" style="width:100%;max-width:360px;height:240px;border-radius:10px;background:#000;margin-top:6px"></video>` : '<div class="small muted">BSL video (link expired, press Refresh)</div>') : '';
  const actions = r => S.ui.supClose === r.id
    ? `<div class="row" style="margin-top:6px"><input id="sup-note" placeholder="What did you do? (internal note)" style="flex:1;min-width:180px"><button class="sm" data-act="sup-close-go" data-id="${r.id}">Close</button><button class="sm sec" data-act="sup-close-cancel">Cancel</button></div>`
    : `<div class="row" style="margin-top:6px;gap:6px">${r.status === 'new' ? `<button class="sm sec" data-act="sup-progress" data-id="${r.id}">I'm on it</button>` : ''}<button class="sm" data-act="sup-close" data-id="${r.id}">${r.kind === 'feedback' ? 'Mark read' : 'Close'}</button></div>`;
  return `<div class="card" id="sup-staff" style="margin-top:16px;border-color:#E6007E">
    <div class="row" style="justify-content:space-between"><h2 style="margin:0">Help &amp; support</h2>
      <div class="row" style="gap:10px"><span class="toggle"><button class="sw ${live ? 'on' : ''}" data-act="sup-online" aria-label="Online for BSL support"></button> ${live ? 'You are online for BSL video calls' : 'Go online for BSL video calls'}</span></div></div>
    <div class="small" style="margin:8px 0">Topics I answer: ${supTopics(X.cfg).map(t => `<label style="margin-right:10px;white-space:nowrap"><input type="checkbox" class="sup-agent-topic" data-change="sup-topics" value="${esc(t.key)}" ${(me.topics || []).includes(t.key) ? 'checked' : ''}> ${esc(t.label)}</label>`).join('')}</div>
    <p class="muted small" style="margin:0 0 10px">Online now: ${(X.online || []).length ? esc(X.online.map(a => a.first_name).join(', ')) : 'nobody'}. Clients only see the "BSL video call now" button when someone is online for their topic. Keep this page open while you're online; you'll hear a chime when a call comes in.</p>
    <div id="sup-alert">${supAlertHtml(waiting, X)}</div>
    <div class="grid g2" style="margin-top:8px">
      <div><h3 class="small" style="margin:6px 0">Messages and calls to follow up (${msgs.length})</h3>${msgs.length ? msgs.map(r => `<div style="border-top:1px solid #eef2f8;padding:10px 0">
        <div class="row" style="justify-content:space-between"><div><b>${esc(supName(r))}</b> · ${esc(supTopicLabel(X.cfg, r.topic))}${contact(r)}</div><div class="small muted">${ago(r.created_at)} ${badge(r.status === 'in_progress' ? 'in_progress' : r.status === 'answered' ? 'confirmed' : 'requested').replace('Confirmed', 'Call answered').replace('Requested', 'New').replace('In progress', 'In progress')}</div></div>
        ${r.kind === 'live_call' ? '<div class="small">Live video call</div>' : ''}${r.message ? `<div style="white-space:pre-wrap;margin-top:4px">${esc(r.message)}</div>` : ''}${video(r)}
        ${r.reply_by ? `<div class="small muted" style="margin-top:4px">Reply by <b>${esc(REPLY_BY[r.reply_by] || r.reply_by)}</b></div>` : ''}${r.booking ? `<div class="small muted">Booking ${esc(r.booking.reference)}</div>` : ''}
        ${actions(r)}</div>`).join('') : '<div class="empty">Nothing waiting. 🎉</div>'}</div>
      <div><h3 class="small" style="margin:6px 0">Feedback, last 90 days${X.feedback.length ? ` · average ${avg.toFixed(1)} ${stars(Math.round(avg))} from ${X.feedback.length}` : ''}</h3>
        ${X.feedback.length ? X.feedback.slice(0, 12).map(r => `<div style="border-top:1px solid #eef2f8;padding:10px 0;${r.status === 'new' ? '' : 'opacity:.75'}">
          <div class="row" style="justify-content:space-between"><div>${stars(r.rating)} <b>${esc(supName(r))}</b>${r.booking ? `<div class="muted small">${esc(r.booking.reference)} · ${esc(r.booking.interpreter_name || '')} · ${fdate(r.booking.start_date)}</div>` : ''}</div><div class="small muted">${ago(r.created_at)}${r.status === 'new' ? ' <span class="b m">New</span>' : ''}</div></div>
          ${r.message ? `<div style="white-space:pre-wrap;margin-top:4px">${esc(r.message)}</div>` : ''}${video(r)}${r.status === 'new' ? actions(r) : r.staff_note ? `<div class="small muted">Note: ${esc(r.staff_note)}</div>` : ''}</div>`).join('') : '<div class="empty">No feedback yet.</div>'}
        ${newFb.length > 12 ? `<p class="small muted">${newFb.length} new in total.</p>` : ''}</div>
    </div></div>`;
}
function supAlertHtml(waiting, X) {
  if (!waiting.length) return '';
  return waiting.map(r => `<div class="msg" style="background:#fde0ef;display:flex;gap:12px;align-items:center;flex-wrap:wrap"><b>🤟 ${esc(supName(r))} is waiting for a BSL video call</b>
    <span class="small">${esc(supTopicLabel(X.cfg, r.topic))} · waiting since ${new Date(r.created_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span>
    <button class="sm mag" data-act="sup-answer" data-id="${r.id}">Answer</button></div>`).join('');
}

// Every 15 seconds: keep "online" fresh and check for waiting calls, without redrawing the page.
let supSeen = new Set();
function chime() { try { const a = new (window.AudioContext || window.webkitAudioContext)(); [0, .18].forEach((t, i) => { const o = a.createOscillator(), g = a.createGain(); o.frequency.value = i ? 880 : 660; o.connect(g); g.connect(a.destination); g.gain.setValueAtTime(.15, a.currentTime + t); g.gain.exponentialRampToValueAtTime(.001, a.currentTime + t + .4); o.start(a.currentTime + t); o.stop(a.currentTime + t + .45); }); } catch (e) {} }
async function supPoll() {
  if (!S.user || !S.data || !S.data.sup) return;
  const X = S.data.sup;
  // only keep someone online who is actually here: an "online" left over from a page closed hours ago is not refreshed
  const live = X.me && X.me.online && X.me.last_seen && Date.now() - new Date(X.me.last_seen) < 3 * 6e4;
  if (live) { await sb.rpc('support_heartbeat'); X.me.last_seen = new Date().toISOString(); }
  const { data } = await sb.from('support_requests').select('id,topic,created_at,status,kind,person:people!support_requests_person_id_fkey(first_name,last_name,email)').eq('kind', 'live_call').eq('status', 'waiting').order('created_at');
  const waiting = data || [];
  const mine = live ? waiting.filter(r => (X.me.topics || []).includes(r.topic || 'other')) : waiting;
  const fresh = mine.filter(r => !supSeen.has(r.id));
  fresh.forEach(r => supSeen.add(r.id));
  if (fresh.length && live) { chime(); flash(`${supName(fresh[0])} is waiting for a BSL video call.`); }
  document.title = mine.length ? `(${mine.length}) BSL call waiting · ${TITLE}` : TITLE;
  const box = root.querySelector('#sup-alert'); if (box) box.innerHTML = supAlertHtml(waiting, X);
}
if (!window.__cbslSupPoll) window.__cbslSupPoll = setInterval(() => supPoll().catch(() => {}), 15000);

async function SUP_ACT(act, t) {
  const X = S.data.sup;
  if (act === 'sup-online') {
    const on = !(X.me && X.me.online && X.me.last_seen && Date.now() - new Date(X.me.last_seen) < 3 * 6e4);
    const topics = [...root.querySelectorAll('.sup-agent-topic:checked')].map(x => x.value);
    if (on && !topics.length) return flash('Tick at least one topic you can answer.', true);
    const { error } = await sb.rpc('support_set_online', { p_online: on, p_topics: topics });
    if (error) return flash(error.message, true);
    if (on) chime(); // also unlocks sound in the browser for later alerts
    await load(); return flash(on ? "You're online for BSL video calls. Keep this page open." : "You're offline for BSL video calls.");
  }
  if (act === 'sup-topics') {
    const topics = [...root.querySelectorAll('.sup-agent-topic:checked')].map(x => x.value);
    const { error } = await sb.rpc('support_set_online', { p_online: !!(X.me && X.me.online), p_topics: topics });
    if (error) return flash(error.message, true);
    X.me = Object.assign(X.me || {}, { topics }); return flash('Topics saved.');
  }
  if (act === 'sup-answer') {
    const { error } = await sb.rpc('support_answer', { p_id: t.dataset.id });
    if (error) { await load(); return flash(error.message, true); }
    await openCall(t.dataset.id, 'staff');
    return load();
  }
  if (act === 'sup-progress') { const { error } = await sb.rpc('support_update', { p_id: t.dataset.id, p_status: 'in_progress', p_note: null }); if (error) return flash(error.message, true); await load(); return flash("Marked as yours. The client's details are on the card."); }
  if (act === 'sup-close') { S.ui.supClose = t.dataset.id; return draw(); }
  if (act === 'sup-close-cancel') { S.ui.supClose = null; return draw(); }
  if (act === 'sup-close-go') {
    const { error } = await sb.rpc('support_update', { p_id: t.dataset.id, p_status: 'closed', p_note: root.querySelector('#sup-note')?.value || '' });
    if (error) return flash(error.message, true);
    S.ui.supClose = null; await load(); return flash('Closed.');
  }
}

// ---- Repeating bookings (series) ----
const serOf = (b, D) => b && b.series_id ? (D.series || []).find(s => s.id === b.series_id) || null : null;
const serSessions = (s, D) => D.bookings.filter(b => b.series_id === s.id).sort((a, b) => (a.series_index || 0) - (b.series_index || 0));
const SER_DONE = ['cancelled', 'completed', 'timesheet_in', 'invoiced', 'paid'];
// series line on the selected (unfilled) booking: what it is, and change / cancel later sessions, or make a one-off repeat
function serPanel(b, D) {
  const s = serOf(b, D);
  if (!b.series_id) {
    if (S.ui.serStart !== b.id) return `<div class="small" style="margin-top:6px"><button class="sm sec" data-act="ser-start-open" data-id="${b.id}">Make this repeat</button></div>`;
    return `<div class="msg small" style="margin-top:8px"><b>Make ${esc(b.reference)} repeat</b> (same day and time; each session becomes its own booking)
      <div class="row" style="margin-top:6px"><select id="ser-rpt"><option value="weekly">Every week</option><option value="fortnightly">Every two weeks</option><option value="monthly">Every month</option></select>
      <input id="ser-count" type="number" min="2" max="104" placeholder="Sessions in total" style="width:150px"> <span class="muted">or last date</span> <input id="ser-until" type="date">
      <button class="sm" data-act="ser-start-go" data-id="${b.id}">Create repeats</button><button class="sm sec" data-act="ser-start-open">Cancel</button></div>
      <div class="muted">Leave both empty to repeat until cancelled (kept booked 12 weeks ahead).</div></div>`;
  }
  const all = s ? serSessions(s, D) : [], later = all.filter(x => (x.series_index || 0) >= (b.series_index || 0) && !SER_DONE.includes(x.status));
  return `<div class="small" style="margin-top:8px;padding:8px 10px;background:#f6f8fc;border-radius:10px">${seriesTag(b, s)} <b>${esc(REPEAT_LABEL[b.repeats] || '')}</b> ${s ? '· ' + esc(seriesUntil(s)) + ' · ' + esc(s.reference) : ''}
    · ${later.length} session${later.length === 1 ? '' : 's'} from this one${later.length ? ', ' + later.filter(x => !OPEN(x)).length + ' filled' : ''}
    ${s && s.stopped_reason ? `<div style="color:#b3261e">${esc(s.stopped_reason)}</div>` : ''}
    <div class="row" style="margin-top:6px"><button class="sm sec" data-act="ser-edit" data-id="${b.id}">Change this and later sessions</button><button class="sm sec" data-act="ser-cancel" data-id="${b.id}">Cancel this and later sessions</button></div>
    ${S.ui.serEdit === b.id ? serEditForm(b) : ''}</div>`;
}
function serEditForm(b) {
  return `<div class="row" style="margin-top:8px;flex-wrap:wrap;gap:8px"><label class="small">Start time<br><input id="se-time" type="time" step="300" value="${esc(b.start_time || '')}"></label>
    <label class="small">Length<br><select id="se-len">${NB_LEN.map(([v, l]) => `<option value="${v}" ${Number(b.duration_minutes) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
    ${b.service === 'onsite' ? `<label class="small">Address<br><input id="se-address" value="${esc(b.address || '')}"></label><label class="small">Town<br><input id="se-town" value="${esc(b.town || '')}"></label><label class="small">Postcode<br><input id="se-postcode" value="${esc(b.postcode || '')}" style="width:100px"></label>`
      : `<label class="small">Meeting link<br><input id="se-link" value="${esc(b.meeting_link || '')}" style="width:260px"></label>`}
    <button class="sm" data-act="ser-save" data-id="${b.id}" style="align-self:end">Save for this and later sessions</button></div>
    <div class="muted small">Booked interpreters and the client get one "changed" message. To move the day, cancel the rest and book a new series.</div>`;
}
function seriesCard(D) {
  const now = new Date();
  const list = (D.series || []).filter(s => s.status === 'active' || serSessions(s, D).some(b => startOf(b) && startOf(b) >= now && !SER_DONE.includes(b.status)));
  if (!list.length) return '';
  return `<div class="card" style="margin-top:16px"><h2>Repeating bookings</h2><table><tr><th>Client</th><th>Pattern</th><th>Next</th><th>Coming up</th><th></th></tr>
    ${list.map(s => { const all = serSessions(s, D), up = all.filter(b => startOf(b) && startOf(b) >= now && !SER_DONE.includes(b.status)), nx = up[0], open = up.filter(OPEN), c = all[0] || {};
      return `<tr><td><b>${esc(c.client_name || c.deaf_person_name || '')}</b><div class="muted small">${esc(s.reference)}${c.organisation ? ' · ' + esc(c.organisation) : ''}</div></td>
      <td>${esc(REPEAT_LABEL[s.repeats] || s.repeats)} · ${esc(s.start_time || c.start_time || '')}<div class="muted small">${esc(seriesUntil(s))}${s.status !== 'active' ? ' · ' + esc(s.status) : ''}</div>${s.stopped_reason ? `<div class="small" style="color:#b3261e">${esc(s.stopped_reason)}</div>` : ''}</td>
      <td>${nx ? when(nx) + '<div class="muted small">' + esc(nx.interpreter_name || 'No interpreter yet') + '</div>' : '<span class="muted">–</span>'}</td>
      <td>${up.length} session${up.length === 1 ? '' : 's'}<div>${open.length ? `<span class="b a">${open.length} awaiting cover</span>` : up.length ? '<span class="b g">All filled</span>' : ''}</div></td>
      <td style="text-align:right;white-space:nowrap">${open.length ? `<button class="sm" data-act="ser-open" data-id="${open[0].id}">Fill</button> ` : ''}${nx ? `<button class="sm sec" data-act="ser-cancel" data-id="${nx.id}">Cancel the rest</button>` : ''}</td></tr>`; }).join('')}</table>
    <p class="muted small">Each session is its own booking with its own reference. New sessions are added each night, 12 weeks ahead, until the series ends. Pick a session awaiting cover to send offers, or use <b>Assign to series</b> to book one interpreter for all of them.</p></div>`;
}
async function SER_ACT(act, t) {
  const D = D0(), id = t.dataset.id, b = id && D.bookings.find(x => x.id === id);
  if (act === 'ser-start-open') { S.ui.serStart = S.ui.serStart === id || !id ? null : id; return draw(); }
  if (act === 'ser-start-go') {
    const v = k => root.querySelector('#' + k)?.value || '';
    const count = v('ser-count') ? Number(v('ser-count')) : null, until = v('ser-until') || null;
    if (count !== null && count < 2) return flash('A series needs at least 2 sessions.', true);
    const { data, error } = await sb.rpc('start_series', { p_booking: id, p_repeats: v('ser-rpt'), p_until: until, p_count: count });
    if (error) return flash(error.message, true);
    S.ui.serStart = null; await load();
    return flash(`${b.reference} now repeats: ${data.sessions} sessions booked${data.status === 'active' ? ' so far' : ''}.${data.stopped_reason ? ' ' + data.stopped_reason + '.' : ''}`);
  }
  if (act === 'ser-edit') { S.ui.serEdit = S.ui.serEdit === id ? null : id; return draw(); }
  if (act === 'ser-save') {
    const p = {}, v = k => root.querySelector('#' + k);
    if (v('se-time') && v('se-time').value !== (b.start_time || '')) p.start_time = v('se-time').value;
    if (v('se-len') && Number(v('se-len').value) !== Number(b.duration_minutes)) p.duration_minutes = Number(v('se-len').value);
    [['se-address', 'address'], ['se-town', 'town'], ['se-postcode', 'postcode'], ['se-link', 'meeting_link']].forEach(([k, f]) => { if (v(k) && v(k).value.trim() !== (b[f] || '')) p[f] = v(k).value.trim(); });
    if (!Object.keys(p).length) return flash('Nothing has changed.', true);
    const { data, error } = await sb.rpc('staff_update_series', { p_booking: id, p });
    if (error) return flash(error.message, true);
    S.ui.serEdit = null; await load(); return flash(`Changed ${data.changed} session${data.changed === 1 ? '' : 's'}.`);
  }
  if (act === 'ser-cancel') { mbOpen(id, 'cancel', { scope: 'rest' }); return; }
  if (act === 'ser-open') { S.ui.tab = ''; S.ui.sel = id; S.ui.pick = {}; draw(); root.querySelector('.card .sel')?.scrollIntoView({ block: 'center' }); return showMatch(); }
  if (act === 'ser-assign') {
    const sb0 = D.bookings.find(x => x.id === S.ui.sel), m = sb0 && rank(sb0, D).find(x => x.p.id === id);
    if (!sb0 || !m) return;
    const note = prompt(`Book ${m.name} on ${sb0.reference} and every later session in this series that still needs someone? Only do this if they have agreed to the whole series. Sessions they can't do (a clash, time off, documents expiring) are left in Bookings awaiting cover.\n\nHow did they agree? (kept on the record)`, 'Agreed to the series by phone');
    if (note === null) return;
    const { data, error } = await sb.rpc('staff_assign_series', { p_booking: sb0.id, p_person: id, p_note: note });
    if (error) return flash(error.message, true);
    S.ui.pick = {}; await load();
    const sk = data.skipped || [];
    return flash(`${m.name} is booked on ${data.assigned.length} session${data.assigned.length === 1 ? '' : 's'}.` + (sk.length ? ` Not booked on ${sk.map(x => `${x.reference} (${x.why})`).join('; ')}.` : ''), !!sk.length && !data.assigned.length);
  }
}
// ===== Proposals: sessions saved here are booked automatically once the client accepts the proposal in the CRM =====
const PQ_OPEN = ['draft', 'sent', 'failed'];
function nbProposalRow(D, c) {
  const em = (c ? c.email : nv('nb-email') || '').trim().toLowerCase();
  const mine = (D.proposals || []).filter(x => PQ_OPEN.includes(x.status) && (c ? x.client_id === c.id || (em && x.client_email === em) : em && x.client_email === em));
  const cur = nv('nb-pq');
  return `<h3 style="font-size:14px;margin:6px 0 0">Or save as a proposal</h3>
    <p class="muted small" style="margin:4px 0 0">For a new customer, or anyone who needs to accept a price first. Nothing is booked yet. Send the proposal from the CRM; when the client signs or accepts it, these sessions are booked automatically.</p>
    <div style="display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));margin:8px 0 14px">
      <label class="small">Proposal<br><select id="nb-pq">${[['', 'New proposal']].concat(mine.map(x => [x.id, `Add to ${x.reference} (${(x.sessions || []).length} session${(x.sessions || []).length === 1 ? '' : 's'})`])).map(([v, l]) => `<option value="${v}" ${cur === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      <label class="small">Valid until (default 14 days)<br><input id="nb-pq-valid" type="date" value="${esc(nv('nb-pq-valid'))}"></label>
      <div style="align-self:end"><button class="sec" data-act="nb-proposal" ${S.ui.nb.busy ? 'disabled' : ''}>Save as proposal</button></div>
    </div>`;
}
function pqSession(x) {
  const d = x.start_date ? new Date(x.start_date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : '';
  return `${d} ${esc(x.start_time || '')} · ${hrs(Number(x.duration_minutes || 60))} · ${svc(x.service)}${x.support_type && x.support_type !== 'interpreter' ? ' · ' + who(x) : ''}${x.service === 'onsite' && (x.postcode || x.town) ? ' · ' + esc(x.postcode || x.town) : ''}`;
}
const PQ_BADGE = { draft: '<span class="b a">Not sent yet</span>', sent: '<span class="b">Waiting for client</span>', booked: '<span class="b g">Accepted · booked</span>', failed: '<span class="b r">Accepted · not booked</span>', cancelled: '<span class="b">Cancelled</span>', expired: '<span class="b">Expired</span>' };
function proposalsCard(D) {
  const all = D.proposals || [];
  const open = all.filter(x => PQ_OPEN.includes(x.status));
  const recent = all.filter(x => !PQ_OPEN.includes(x.status) && new Date(x.updated_at) > new Date(Date.now() - 14 * 864e5));
  if (!open.length && !recent.length) return '';
  const refOf = id => (D.bookings.find(b => b.id === id) || {}).reference || '';
  const row = x => `<tr><td><b>${esc(x.reference)}</b><div class="muted small">made ${new Date(x.created_at).toLocaleDateString('en-GB')}${x.valid_until ? ' · valid to ' + fdatey(x.valid_until) : ''}</div></td>
    <td>${esc(x.client_name || '')}<div class="muted small">${esc(x.client_email || '')}</div></td>
    <td class="small">${(x.sessions || []).map((s, i) => `<div>${pqSession(s)}${PQ_OPEN.includes(x.status) && x.sessions.length > 1 ? ` <a href="#" data-act="pq-remove" data-id="${x.id}" data-n="${i + 1}" title="Take this session out">remove</a>` : ''}</div>`).join('')}</td>
    <td class="small">${PQ_BADGE[x.status] || esc(x.status)}${x.crm_document_name ? `<div class="muted">CRM: ${esc(x.crm_document_name)}${x.crm_status ? ' · ' + esc(x.crm_status) : ''}</div>` : x.crm_document_ref ? `<div class="muted">CRM link saved, not found yet</div>` : PQ_OPEN.includes(x.status) ? '<div class="muted">No CRM document linked yet</div>' : ''}
      ${x.status === 'booked' ? `<div>${(x.booking_ids || []).map(refOf).filter(Boolean).map(esc).join(', ')}</div>` : ''}${x.error ? `<div style="color:#9b1f1f">${esc(x.error)}</div>` : ''}</td>
    <td style="white-space:nowrap;text-align:right">${PQ_OPEN.includes(x.status) ? `${x.status === 'failed' ? `<button class="sm" data-act="pq-retry" data-id="${x.id}">Retry</button>` : `<button class="sm" data-act="pq-accept" data-id="${x.id}" title="The client accepted by email or phone: book the sessions now">Mark accepted</button>`}
      <button class="sm sec" data-act="pq-link" data-id="${x.id}">${x.crm_document_ref || x.crm_document_id ? 'Change CRM link' : 'Link CRM document'}</button>
      <button class="sm sec" data-act="pq-cancel" data-id="${x.id}">Cancel</button>` : ''}</td></tr>`;
  return `<div class="card" style="margin-top:16px"><h2>Proposals</h2>
    <table><tr><th>Proposal</th><th>Client</th><th>Sessions</th><th>Status</th><th></th></tr>${open.concat(recent).map(row).join('')}</table>
    <p class="muted small">Send each proposal from the CRM (Documents &amp; Contracts) to the client's contact. The system finds it by the client's email, or you can paste its link with <b>Link CRM document</b>. Every 5 minutes it checks the CRM: once the client signs or accepts, the sessions are booked and go into Bookings awaiting cover, and the client gets the usual "request received" message. If a session can't be booked (for example its date has passed), the reason shows here: fix it and press <b>Retry</b>.</p></div>`;
}
async function PQ_ACT(act, t) {
  const x = (D0().proposals || []).find(p => p.id === t.dataset.id); if (!x) return;
  let action = act.slice(3), value = null;
  if (action === 'link') { value = prompt(`Paste the CRM document's link or id for ${x.reference} (${x.client_name || ''}).\nLeave empty to unlink it.`, x.crm_document_ref || ''); if (value === null) return; if (!value.trim()) action = 'unlink'; }
  if (action === 'accept' && !confirm(`Mark ${x.reference} accepted and book its ${(x.sessions || []).length} session(s) now? The client gets the usual "request received" message.`)) return;
  if (action === 'cancel' && !confirm(`Cancel proposal ${x.reference}? Nothing will be booked from it.`)) return;
  if (action === 'remove') { value = t.dataset.n; if (!confirm(`Take session ${value} out of ${x.reference}?`)) return; }
  const { data, error } = await sb.rpc('staff_proposal_action', { p_id: x.id, p_action: action, p_value: value });
  if (error) return flash(error.message, true);
  await load();
  if (data.status === 'failed') return flash(`${x.reference} couldn't be booked: ${data.error}`, true);
  return flash(data.status === 'booked' ? `${x.reference} booked: ${(data.booking_ids || []).length} booking(s) are in Bookings awaiting cover.` : `${x.reference} updated.`);
}

// ---- manage one booking: cancel (and undo), take someone off, take back an offer (supabase/migrations/staff_cancel_swap.sql) ----
const MB_CLOSED = ['timesheet_in', 'completed', 'invoiced', 'paid'];
const CANCEL_WHY = [['client', 'The client cancelled, or didn\'t turn up'], ['no_cover', 'We can\'t cover it (interpreter pulled out, no replacement)'], ['office', 'Our decision or a booking mistake']];
const LOG_WHY = { client: 'client cancelled', no_cover: 'couldn\'t cover it', office: 'our decision or a mistake', pulled_out: 'they pulled out', swapped: 'we changed who is doing it' };
const onJob = (b, id) => !!id && (b.interpreter_id === id || b.coworker_id === id);
const offerBadge = o => o.status === 'withdrawn' ? '<span class="b">Taken back</span>' : o.status === 'accepted' ? '<span class="b">Was booked</span>' : badge(o.status);
const gbp2d = v => '£' + Number(v || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const mbv = id => { const M = S.ui.mb; return (M && M.vals && M.vals[id]) || ''; };
function mbKeep() { const M = S.ui.mb; if (!M) return; root.querySelectorAll('#mb-card [id^="mb-"]').forEach(x => { if ('value' in x && x.tagName !== 'BUTTON') M.vals[x.id] = x.type === 'checkbox' ? (x.checked ? '1' : '') : x.value; }); }
function mbOpen(id, mode, vals) {
  S.ui.mb = { id, mode: mode || null, vals: {}, log: null, terms: null };
  if (vals && vals.scope) S.ui.mb.vals['mb-scope'] = vals.scope;
  const from = document.activeElement; S.ui.mb.from = from && root.contains(from) && from.dataset.act ? [from.dataset.act, from.dataset.id] : null;
  mbLoad(id); draw();
}
// back to the page exactly where it was, on the button that opened the panel
function mbClose() {
  const f = S.ui.mb && S.ui.mb.from; S.ui.mb = null; draw();
  if (f) [...root.querySelectorAll(`[data-act="${f[0]}"]`)].find(x => x.dataset.id === f[1])?.focus({ preventScroll: true });
}
// Esc, or a click outside the panel, closes it unless something is being filled in
const mbBusy = () => { const M = S.ui.mb; mbKeep(); return !!(M.mode || M.busy || mbv('mb-team').trim()); };
document.addEventListener('keydown', e => { if (e.key === 'Escape' && S.ui.mb && !mbBusy()) mbClose(); });
root.addEventListener('mousedown', e => { if (e.target.classList.contains('ov') && S.ui.mb && !mbBusy()) mbClose(); });
async function mbLoad(id) {
  const [log, terms, ledger, est, prices, sheets] = await Promise.all([
    sb.from('booking_log').select('*').eq('booking_id', id).order('at', { ascending: false }).limit(50).then(r => r.data || [], () => []),
    sb.rpc('staff_cancel_preview', { p_booking: id }).then(r => r.error ? { failed: true } : r.data || {}, () => ({ failed: true })),
    sb.from('ledger_entries').select('entry_type,amount,status,description,person_id').eq('booking_id', id).neq('status', 'void').order('created_at').then(r => r.data || [], () => []),
    sb.rpc('booking_estimate', { p_booking: id }).then(r => Array.isArray(r.data) ? r.data : [], () => []),
    sb.from('booking_prices').select('*').eq('booking_id', id).then(r => r.data || [], () => []),
    sb.from('timesheets').select('id,interpreter_id,start_time,end_time,break_minutes,worked_minutes,status').eq('booking_id', id).neq('status', 'rejected').order('submitted_at').then(r => r.data || [], () => [])]);
  const M = S.ui.mb; if (!M || M.id !== id) return;
  mbKeep(); const first = !M.terms; Object.assign(M, { log, terms, ledger, est, prices, sheets }); if (first && mbv('mb-why')) mbDefaults(); draw();
}
// ticks follow the reason until someone changes them
function mbDefaults() {
  const M = S.ui.mb, why = mbv('mb-why');
  M.vals['mb-charge'] = why === 'client' ? '1' : '';
  M.vals['mb-payall'] = why === 'client' || why === 'office' ? '1' : '';
  ((M.terms && M.terms.pay) || []).forEach(p => { M.vals['mb-pay-' + p.id] = M.vals['mb-payall']; });
}
function mbFound(D) {
  const s = (S.ui.mbq || '').trim().toLowerCase(); if (!s) return '';
  const all = D.bookings.filter(b => [b.reference, b.client_name, b.deaf_person_name, b.organisation, b.interpreter_name, b.coworker_name].some(v => String(v || '').toLowerCase().includes(s)));
  const now = Date.now(), list = all.sort((a, b) => { const x = startOf(a), y = startOf(b), fx = !x || x >= now, fy = !y || y >= now; return fx !== fy ? (fx ? -1 : 1) : fx ? (x || 0) - (y || 0) : y - x; }).slice(0, 25);
  return `<div class="card" style="margin-top:14px"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Bookings matching "${esc(S.ui.mbq)}"</h2><button class="sm sec" data-act="mb-find-clear">Close</button></div>
    ${list.length ? `<table style="margin-top:8px"><tr><th>When</th><th>Client</th><th>Interpreter</th><th>Status</th><th></th></tr>${list.map(b => `<tr><td><b>${when(b)}</b><div class="muted small">${esc(b.reference)}</div></td><td>${esc(b.client_name || b.deaf_person_name || '–')}<div class="muted small">${esc(b.organisation || '')}</div></td><td>${esc(b.interpreter_name || '–')}${b.coworker_name ? '<div class="muted small">+ ' + esc(b.coworker_name) + '</div>' : ''}</td><td>${badge(b.status)}</td><td style="text-align:right"><button class="sm sec" data-act="mb-open" data-id="${b.id}">Manage</button></td></tr>`).join('')}</table>
      ${all.length > list.length ? `<p class="muted small">Showing 25 of ${all.length}, coming up first. Type more to narrow it down.</p>` : ''}` : '<div class="empty">Nothing found. Try the reference, or part of a name.</div>'}</div>`;
}
function mbLogLine(l) {
  const d = l.detail || {}, why = l.reason ? ' (' + (LOG_WHY[l.reason] || l.reason) + ')' : '';
  const what = l.action === 'cancelled' ? 'Cancelled' + (d.series ? ' with the rest of the series' : '') + why + (Number(d.charge) ? ' · charge ' + gbp2d(d.charge) : '') + (Number(d.pay) ? ' · pay ' + gbp2d(d.pay) : '')
    : l.action === 'restored' ? 'Put back' + (d.kept ? ' with ' + (d.people || []).join(' and ') : ', needs an interpreter')
    : l.action === 'offer_removed' ? 'Took back the offer to ' + d.person
    : l.action === 'offered_again' ? 'Offered again to ' + d.person
    : l.action === 'person_removed' ? d.person + ' taken off' + why + (Number(d.pay) ? ' · paid ' + gbp2d(d.pay) : '')
    : l.action === 'time_changed' ? `Moved from ${d.from} to ${d.to}` + ((d.asked || []).length ? ' · asked ' + d.asked.join(' and ') + ' to accept again' : '')
    : l.action === 'worked_changed' ? `${d.person || 'Interpreter'}'s worked time changed from ${d.from} to ${d.to} · charge ${gbp2d(d.charge)} · pay ${gbp2d(d.pay)}`
    : l.action === 'price_set' ? `${d.side === 'pay' ? 'Pay for ' + (d.person || 'interpreter') : 'Client price'} ${d.amount == null ? 'put back to the normal rate' : 'set to ' + gbp2d(d.amount)}${d.was != null ? ' (was ' + gbp2d(d.was) + ')' : ''}` : label(l.action);
  return `<tr><td class="small" style="white-space:nowrap">${new Date(l.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td><td class="small">${esc(what)}${l.note ? `<div class="muted">${esc(l.note)}</div>` : ''}</td><td class="small">${esc(l.by_name || '')}</td></tr>`;
}
function mbCard(D) {
  const M = S.ui.mb; if (!M) return '';
  const b = D.bookings.find(x => x.id === M.id); if (!b) return '';
  const past = startOf(b) && startOf(b) <= new Date(), over = endOf(b) && endOf(b) <= new Date(), closed = MB_CLOSED.includes(b.status), T = M.terms;
  const people = [[b.interpreter_id, b.interpreter_name], [b.coworker_id, b.coworker_name]].filter(x => x[0]);
  const offers = D.offers.filter(o => o.booking_id === b.id && o.status === 'sent');
  const pn = id => { const p = D.interpreters.find(x => x.id === id); return p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : 'Someone'; };
  const chk = (id, text) => `<label class="small" style="display:block;margin-top:6px"><input type="checkbox" id="${id}" ${mbv(id) ? 'checked' : ''}> ${text}</label>`;
  const box = inner => `<div class="msg" style="margin-top:12px">${inner.replace(/class="sec"/g, 'class="sec" style="background:#fff"')}</div>`;
  let form = '';
  if (M.mode === 'cancel') {
    const why = mbv('mb-why'), rest = mbv('mb-scope') === 'rest' && b.series_id;
    form = box(`<b>Cancel ${esc(b.reference)}</b>
      <div class="row" style="margin-top:8px;gap:10px"><label class="small" style="max-width:100%">Why?<br><select id="mb-why" style="max-width:100%" data-change="mb-why"><option value="">Choose…</option>${CANCEL_WHY.map(([v, l]) => `<option value="${v}" ${why === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        ${b.series_id ? `<label class="small" style="max-width:100%">Which sessions?<br><select id="mb-scope" style="max-width:100%" data-change="mb-redraw"><option value="one">Just this one</option><option value="rest" ${rest ? 'selected' : ''}>This and every later one (stops the series)</option></select></label>` : ''}</div>
      ${!why ? '' : !T ? '<p class="small muted">Checking charges…</p>' : T.failed ? '<p class="small" style="margin:8px 0 0">We couldn\'t check the charges for this booking. Close it and open it again before cancelling.</p>'
        : why === 'no_cover' ? '<p class="small" style="margin:8px 0 0">The client isn\'t charged and the interpreter isn\'t paid.</p>'
        : rest ? `<div style="margin-top:6px">${chk('mb-charge', 'Charge the client for any session inside the late-cancellation window')}${chk('mb-payall', 'Pay the interpreter for those sessions')}</div>`
        : T.late && (Number(T.charge) || T.pay.length) ? `<div style="margin-top:6px" class="small">${past ? 'The start time has passed' : `This is inside the ${T.hours}-hour late-cancellation window`}, so you choose:</div>
          ${Number(T.charge) ? chk('mb-charge', `Charge the client ${gbp2d(T.charge)}`) : ''}${T.pay.map(p => chk('mb-pay-' + p.id, `Pay ${esc(p.name)} ${gbp2d(p.amount)}`)).join('')}`
        : '<p class="small" style="margin:8px 0 0">No late-cancellation charge or pay applies.</p>'}
      <label class="small" style="display:block;margin-top:8px">Note for the team (clients and interpreters don't see this)<br><input id="mb-note" value="${esc(mbv('mb-note'))}" maxlength="1000" style="width:100%;max-width:620px"></label>
      <p class="small muted" style="margin:8px 0">${past && !rest ? 'The session time has passed, so no messages are sent.' : `The client${people.length ? ' and ' + people.map(p => esc(p[1])).join(' and ') + ' get' : ' gets'} a cancellation message.${offers.length ? ' Open offers are taken back.' : ''}`}</p>
      <div class="row" style="gap:8px"><button class="mag" data-act="mb-cancel-go" ${why && T && !T.failed && !M.busy ? '' : 'disabled'}>${rest ? 'Cancel these sessions' : 'Cancel this booking'}</button><button class="sec" data-act="mb-mode">Keep the booking</button></div>`);
  } else if (M.mode === 'remove') {
    const who1 = people.find(p => p[0] === M.person), pay = who1 && T && T.late ? (T.pay || []).find(p => p.id === M.person) : null;
    if (who1) form = box(`<b>Take ${esc(who1[1])} off ${esc(b.reference)}</b>
      <div style="margin-top:8px"><label class="small">Why?<br><select id="mb-rwhy" data-change="mb-redraw" style="max-width:100%"><option value="">Choose…</option><option value="pulled_out" ${mbv('mb-rwhy') === 'pulled_out' ? 'selected' : ''}>They can't do it any more</option><option value="swapped" ${mbv('mb-rwhy') === 'swapped' ? 'selected' : ''}>We want someone else</option></select></label></div>
      ${pay && mbv('mb-rwhy') === 'swapped' ? chk('mb-rpay', `Pay them ${gbp2d(pay.amount)} for the short notice`) : ''}
      ${chk('mb-tell', 'Tell the client now that we\'re finding someone else')}
      <label class="small" style="display:block;margin-top:8px">Note for the team (clients and interpreters don't see this)<br><input id="mb-note" value="${esc(mbv('mb-note'))}" maxlength="1000" style="width:100%;max-width:620px"></label>
      <p class="small muted" style="margin:8px 0">${esc(who1[1])} gets a message that they're off this job. The booking goes back to Bookings awaiting cover, where you can send offers or use <b>Assign now</b>. The client is told as soon as someone new is booked.</p>
      <div class="row" style="gap:8px"><button class="mag" data-act="mb-remove-go" ${M.busy ? 'disabled' : ''}>Take them off</button><button class="sec" data-act="mb-mode">Keep them</button></div>`);
  } else if (M.mode === 'undo') {
    const names = people.map(p => esc(p[1])).join(' and ');
    form = box(`<b>Put ${esc(b.reference)} back</b>
      <p class="small" style="margin:6px 0">${Number(b.charge_total) || Number(b.interpreter_fee) ? 'Its late-cancellation charge and pay are removed. ' : ''}${past ? (people.length ? `The session time has passed, so it goes back with ${names} and they can send their timesheet. No messages are sent.` : 'The session time has passed and nobody was booked, so it can\'t be put back.')
        : people.length ? `${names} ${people.length > 1 ? 'were' : 'was'} told it was cancelled, so check they can still do it. Everyone gets a new message.` : 'It goes back to Bookings awaiting cover, and the client gets a message.'}</p>
      <div class="row" style="gap:8px">${people.length ? `<button class="mag" data-act="mb-undo-go" data-keep="1" ${M.busy ? 'disabled' : ''}>Put back with ${names}</button>` : ''}${past ? '' : `<button class="${people.length ? 'sec' : 'mag'}" data-act="mb-undo-go" ${M.busy ? 'disabled' : ''}>${people.length ? 'Put back, find someone else' : 'Put back'}</button>`}<button class="sec" data-act="mb-mode">Leave it cancelled</button></div>`);
  }
  if (M.mode === 'time') form = box(mbTimeForm(b, people, offers, chk));
  if (M.mode === 'worked') form = box(mbWorkedForm(b, M, pn));
  if (M.mode === 'price') form = box(mbPriceForm(b, D, M, people, offers, pn));
  const hist = (M.log || []).filter(l => l.action !== 'note');
  const canRemove = ['requested', 'offered', 'unfilled', 'confirmed'].includes(b.status) && !over;
  const more = (canRemove && !past && b.service !== 'on_demand' ? '<button class="sec" data-act="mb-mode" data-mode="time">Change date or time</button>' : '')
    + (['timesheet_in', 'completed'].includes(b.status) && (M.sheets || []).length ? '<button class="sec" data-act="mb-mode" data-mode="worked">Change worked times</button>' : '')
    + (isFin() && !['cancelled', 'invoiced', 'paid'].includes(b.status) ? '<button class="sec" data-act="mb-mode" data-mode="price">Change price</button>' : '');
  return `<div class="ov"><div class="card ov-box" id="mb-card" role="dialog" aria-modal="true" aria-label="Manage booking ${esc(b.reference)}" tabindex="-1">
    <div class="row ov-head" style="justify-content:space-between;align-items:flex-start;flex-wrap:nowrap"><div style="min-width:0"><h2 style="margin:0">${esc(b.reference)} · ${esc(b.client_name || b.deaf_person_name || '')} ${badge(b.status)}</h2>
      <div class="muted small">${when(b)} · ${hmin(b.duration_minutes)} · ${svc(b.service)} · ${where(b)} · ${who(b)}${b.organisation ? ' · ' + esc(b.organisation) : ''}</div><div class="muted small">${esc(aboutLine(b))}</div></div>
      <button class="sm sec" style="flex:none" data-act="mb-close">Close</button></div>
    ${b.status === 'cancelled' ? `<div class="small" style="margin-top:8px">Cancelled ${b.cancelled_at ? new Date(b.cancelled_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) : ''}${b.cancellation_reason ? ': ' + esc(b.cancellation_reason) : ''}${Number(b.charge_total) ? ` · late-cancellation charge ${gbp2d(b.charge_total)}` : ''}</div>` : ''}
    <table style="margin-top:10px">${people.map(([id, nm]) => `<tr><td><b>${esc(nm || pn(id))}</b> <span class="b ${b.status === 'cancelled' ? '' : 'g'}">${b.status === 'cancelled' ? 'Was booked' : 'Booked'}</span></td><td style="text-align:right">${canRemove ? `<button class="sm sec" data-act="mb-mode" data-mode="remove" data-id="${id}">Take off this booking</button>` : ''}</td></tr>`).join('')}
      ${offers.map(o => `<tr><td>${esc(pn(o.interpreter_id))} <span class="b bl">Offer sent</span></td><td style="text-align:right"><button class="sm sec" data-act="mb-offer-remove" data-id="${o.id}">Remove offer</button></td></tr>`).join('')}
      ${!people.length && !offers.length ? '<tr><td class="muted small">Nobody booked and no open offers.</td></tr>' : ''}</table>
    ${form || `<div class="row" style="margin-top:12px;gap:8px">${b.status === 'cancelled' ? '<button data-act="mb-mode" data-mode="undo">Undo the cancellation</button>' : closed ? `<span class="small muted">${b.status === 'timesheet_in' ? 'The timesheet is in, so this can\'t be cancelled. Send the timesheet back first if it didn\'t go ahead.' : b.status === 'completed' ? 'This session is approved. Times and prices can change until it\'s invoiced or in a pay run. After that, use Finance → Adjustments.' : 'This session is invoiced. Corrections go through Finance → Adjustments.'}</span>` : '<button class="sec" data-act="mb-mode" data-mode="cancel">Cancel booking</button>'}${OPEN(b) && !past ? `<button class="sec" data-act="mb-fill" data-id="${b.id}">Find someone</button>` : ''}${more}<button class="sec" data-act="nb-copy" data-id="${b.id}">Copy this booking</button></div>`}
    ${mbDetails(b, D)}${mbNotes(M)}
    ${hist.length ? `<h3 style="font-size:13px;margin:16px 0 0">History</h3><table>${hist.map(mbLogLine).join('')}</table>` : ''}</div></div>`;
}
// ---- Changing times and one-off prices (supabase/migrations/times_prices.sql) ----
const isFin = () => (S.me?.roles || []).some(x => ['finance', 'admin'].includes(x));
const mbVal = (id, d) => { const M = S.ui.mb; return M.vals && M.vals[id] != null ? M.vals[id] : d == null ? '' : d; };
const mbNote = hint => `<label class="small" style="display:block;margin-top:8px">${hint}<br><input id="mb-note" value="${esc(mbv('mb-note'))}" maxlength="500" style="width:100%;max-width:620px"></label>`;
function mbTimeForm(b, people, offers, chk) {
  const names = people.map(p => esc(p[1])).join(' and '), len = Number(mbVal('mb-len', b.duration_minutes || 60));
  const lens = NB_LEN.some(x => x[0] === b.duration_minutes) ? NB_LEN : [...NB_LEN, [b.duration_minutes, hmin(b.duration_minutes)]].sort((x, y) => x[0] - y[0]);
  return `<b>Change the date or time of ${esc(b.reference)}</b>
    <div class="row" style="margin-top:8px;gap:10px"><label class="small">Date<br><input id="mb-date" type="date" value="${esc(mbVal('mb-date', b.start_date))}"></label><label class="small">Start time<br><input id="mb-start" type="time" value="${esc(mbVal('mb-start', String(b.start_time || '').padStart(5, '0')))}"></label>
      <label class="small">Length<br><select id="mb-len" data-change="mb-redraw">${lens.map(([v, l]) => `<option value="${v}" ${len === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label></div>
    ${len > 60 && b.support_type === 'interpreter' && (b.interpreters_needed || 1) < 2 ? '<p class="small" style="margin:8px 0 0">Over an hour usually needs two interpreters. This booking is set up for one.</p>' : ''}
    ${people.length ? `<div style="margin-top:4px">${chk('mb-keep', `${names} ${people.length > 1 ? 'have' : 'has'} already agreed to the new time`)}</div>` : ''}
    ${mbNote('Note for the team (clients and interpreters don\'t see this)')}
    <p class="small muted" style="margin:8px 0">${people.length ? (mbv('mb-keep') ? `The booking stays confirmed, and the client and ${names} get a message with the new time.` : `${names} ${people.length > 1 ? 'are' : 'is'} asked to accept again, and the booking isn't confirmed until they do. The client is told we're checking.`) : 'The client gets a message with the new time.'}${offers.length ? ' Open offers go out again with the new time.' : ''}${b.series_id ? ' Only this session moves, not the rest of the series.' : ''}</p>
    <div class="row" style="gap:8px"><button class="mag" data-act="mb-time-go" ${S.ui.mb.busy ? 'disabled' : ''}>Save the new time</button><button class="sec" data-act="mb-mode">Leave it as it is</button></div>`;
}
// what the form starts with: the times on the timesheet, or the booked start plus the minutes worked
function mbWorked(b, t) {
  const m = calMins(b) ?? 540, end = (m + t.worked_minutes + (t.break_minutes || 0)) % 1440, hh = x => String(Math.floor(x / 60)).padStart(2, '0') + ':' + String(x % 60).padStart(2, '0');
  return [t.start_time || hh(m), t.end_time || hh(end), t.break_minutes || 0];
}
function mbWorkedForm(b, M, pn) {
  const list = M.sheets || [], t = list.find(x => x.id === mbVal('mb-ts', '')) || list[0]; if (!t) return '<span class="small muted">Loading…</span>';
  const [s, e, brk] = mbWorked(b, t);
  return `<b>Change the worked times for ${esc(b.reference)}</b>
    <div class="row" style="margin-top:8px;gap:10px">${list.length > 1 ? `<label class="small">Whose?<br><select id="mb-ts" data-change="mb-ts">${list.map(x => `<option value="${x.id}" ${x.id === t.id ? 'selected' : ''}>${esc(pn(x.interpreter_id))}</option>`).join('')}</select></label>` : ''}
      <label class="small">Started<br><input id="mb-ws" type="time" value="${esc(mbVal('mb-ws', s))}"></label><label class="small">Finished<br><input id="mb-we" type="time" value="${esc(mbVal('mb-we', e))}"></label><label class="small">Break (minutes)<br><input id="mb-wb" type="number" min="0" step="5" value="${esc(mbVal('mb-wb', brk))}" style="width:110px"></label></div>
    ${mbNote('Why? For the team, for example "stayed 30 minutes longer"')}
    <p class="small muted" style="margin:8px 0">${list.length > 1 ? 'Each interpreter\'s times are changed separately. ' : ''}The charge and the pay are worked out again.${b.status === 'completed' ? ' The ledger is corrected too.' : t.status === 'confirmed' ? ' The client had confirmed the old times, so they\'ll need to confirm these.' : ''} Nobody gets a message, so let the interpreter know.</p>
    <div class="row" style="gap:8px"><button class="mag" data-act="mb-worked-go" data-id="${t.id}" ${M.busy ? 'disabled' : ''}>Save the worked times</button><button class="sec" data-act="mb-mode">Leave them as they are</button></div>`;
}
function mbPriceForm(b, D, M, people, offers, pn) {
  const f = D.funding.find(x => x.id === b.funding_id) || D.funding.find(x => x.holder_id && x.holder_id === b.client_id && ['active', 'low'].includes(x.status)), atw = b.funding_type === 'atw' || (f && f.funding_type === 'atw');
  const ids = [...new Set([...people.map(p => p[0]), ...offers.map(o => o.interpreter_id)])].filter(id => (D.interpreters.find(x => x.id === id) || {}).employment !== 'employed');
  const opts = [...(atw ? [] : [['charge', 'What the client pays']]), ...ids.map(id => ['pay:' + id, 'What ' + pn(id) + ' is paid'])], cur = opts.some(o => o[0] === mbv('mb-pw')) ? mbv('mb-pw') : (opts[0] || [''])[0];
  const now = (M.prices || []).find(x => cur === (x.side === 'pay' ? 'pay:' + x.person_id : 'charge'));
  if (!opts.length) return `<b>Change the price of ${esc(b.reference)}</b><p class="small" style="margin:8px 0">${atw ? 'Access to Work bookings are always charged at the award letter rate, and nobody is booked yet whose pay could change.' : 'There\'s nothing to change yet.'}</p><button class="sec" data-act="mb-mode">Close</button>`;
  return `<b>Agree a one-off price for ${esc(b.reference)}</b>
    <div class="row" style="margin-top:8px;gap:10px"><label class="small" style="max-width:100%">Which price?<br><select id="mb-pw" data-change="mb-pw" style="max-width:100%">${opts.map(([v, l]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      <label class="small">Total for the session (£)<br><input id="mb-pa" type="number" min="0" step="0.01" value="${esc(mbVal('mb-pa', now ? now.amount : ''))}" style="width:150px"></label></div>
    ${mbNote('Reason (needed, only staff see it)')}
    <p class="small muted" style="margin:8px 0">This replaces the normal rate for this booking only, whatever time is worked. ${cur === 'charge' && (b.interpreters_needed || 1) > 1 ? 'It covers all the interpreters together. ' : ''}Mileage, travel and expenses are still added.${atw ? ' The client\'s price can\'t change, because Access to Work is always charged at the award letter rate.' : ''}</p>
    <div class="row" style="gap:8px"><button class="mag" data-act="mb-price-go" data-id="${cur}" ${M.busy ? 'disabled' : ''}>Save this price</button>${now ? `<button class="sec" data-act="mb-price-go" data-id="${cur}" data-off="1" ${M.busy ? 'disabled' : ''}>Go back to the normal rate</button>` : ''}<button class="sec" data-act="mb-mode">Leave it as it is</button></div>`;
}
// who, where and what it costs: actual ledger lines once there are any, otherwise the rate card estimate
function mbDetails(b, D) {
  const M = S.ui.mb, f = D.funding.find(x => x.id === b.funding_id), L = M.ledger || [], E = M.est || [];
  const row = (k, v) => v ? `<tr><td class="small muted" style="width:110px">${k}</td><td class="small">${v}</td></tr>` : '';
  const link = /^https?:\/\//i.test(b.meeting_link || '') ? `<a href="${esc(b.meeting_link)}" target="_blank" rel="noopener">${esc(b.meeting_link)}</a>` : esc(b.meeting_link || '');
  const pn = id => { const p = D.interpreters.find(x => x.id === id); return p ? nbPerson(p) : ''; };
  const n = Math.max(1, b.interpreters_needed || 1), e0 = E[0];
  const KIND = { interpreter_payout: 'Pay', minutes_used: 'Minutes' };
  const money = L.length ? L.map(l => row(KIND[l.entry_type] || label(l.entry_type), `${l.entry_type === 'minutes_used' ? '' : `<b>${gbp2d(l.amount)}</b> `}${esc(l.description || pn(l.person_id))} <span class="b">${esc(label(l.status))}</span>`)).join('')
    : b.status === 'cancelled' ? row('Charge', 'Nothing charged')
    : !M.est ? row('Charge', '<span class="muted">Loading…</span>')
    : e0 ? row('Charge', `<b>${gbp2d(((M.prices || []).find(x => x.side === 'charge') || { amount: e0.charge * n }).amount)}</b> estimate${n > 1 ? ` (${gbp2d(e0.charge)} for each of ${n})` : ''} <span class="muted">${esc(e0.customer_card || '')}${e0.premium ? ', ' + esc(e0.premium) + ' premium' : ''}</span>`)
      + E.filter(x => x.person_id).map(x => row('Pay', `<b>${gbp2d(Number(x.internal_cost) > 0 ? x.internal_cost : x.pay)}</b> estimate, ${esc(pn(x.person_id))}${Number(x.internal_cost) > 0 ? ' (employed: cost, not pay)' : ''}`)).join('') : row('Charge', 'Not available');
  const free = f ? fundAvail(f) : null, left = free == null ? '' : ` · ${f.award_amount != null ? gbp2d(free) : num(free) + ' min'} free`;
  return `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:14px 24px;margin-top:14px"><div><h3 style="font-size:13px;margin:0">Details</h3><table>
      ${row('Contact', [b.client_name, b.client_email, b.client_phone].filter(Boolean).map(esc).join('<br>'))}${row('Deaf person', b.deaf_person_name !== b.client_name ? esc(b.deaf_person_name || '') : '')}
      ${row('Address', b.service === 'onsite' ? esc([b.address, b.town, b.postcode].filter(Boolean).join(', ')) : '')}${row('Ask for', esc(b.ask_for || ''))}${row('Link', b.service === 'onsite' ? '' : link)}
      ${row('Booking notes', b.notes ? `${esc(b.notes)}<div class="muted">Not private: the client and interpreter can see booking notes.</div>` : '')}</table></div>
    <div><h3 style="font-size:13px;margin:0">Billing</h3><table>${money}
      ${(M.prices || []).map(x => row(x.side === 'pay' ? 'Agreed pay' : 'Agreed price', `<b>${gbp2d(x.amount)}</b>${x.side === 'pay' ? ' for ' + esc(pn(x.person_id)) : ''} <span class="muted">instead of the normal rate. ${esc(x.reason)} (${esc(x.set_by_name || 'Staff')}, ${noteAt(x.set_at)})</span>`)).join('')}
      ${row('Paid by', f ? `${esc(f.reference)} · ${esc(label(f.funding_type))}${left}` : esc(b.funding_type ? label(b.funding_type) : 'No funding linked'))}${row('PO number', esc(b.po_number || ''))}</table></div></div>`;
}
const noteAt = d => new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const noteDel = l => l.action === 'note' && S.me && l.by_id === S.me.id ? ` <button class="sm sec" data-act="cal-note-del" data-id="${l.id}">Delete</button>` : '';
function mbNotes(M) {
  const list = (M.log || []).filter(l => l.action === 'note');
  return `<h3 style="font-size:13px;margin:16px 0 0">Team notes</h3><div class="muted small">Only staff can see these.</div>
    ${list.map(l => `<div style="border-top:1px solid #eef2f8;padding:8px 0;margin-top:6px"><div class="small muted"><b>${esc(l.by_name || 'Staff')}</b> · ${noteAt(l.at)}${noteDel(l)}</div><div style="white-space:pre-wrap">${esc(l.note)}</div></div>`).join('')}
    <div style="margin-top:8px"><textarea id="mb-team" maxlength="2000" aria-label="New team note" placeholder="Add a note for the team" style="min-height:54px">${esc(mbv('mb-team'))}</textarea><button class="sm" data-act="mb-note-add" style="margin-top:6px" ${M.busy ? 'disabled' : ''}>Add note</button></div>`;
}
async function MB_ACT(act, t) {
  const D = D0(), M = S.ui.mb, b = M && D.bookings.find(x => x.id === M.id);
  if (act === 'mb-find') { S.ui.mbq = (root.querySelector('#mb-q')?.value || '').trim(); return draw(); }
  if (act === 'mb-find-clear') { S.ui.mbq = ''; return draw(); }
  if (act === 'mb-open') return mbOpen(t.dataset.id, t.dataset.mode);
  if (act === 'mb-close') return mbClose();
  if (act === 'mb-fill') { S.ui.mb = null; S.ui.tab = ''; S.ui.sel = t.dataset.id; S.ui.pick = {}; draw(); root.querySelector('.card .sel')?.scrollIntoView({ block: 'center' }); return showMatch(); }
  if (act === 'mb-offer-remove') {
    const { data, error } = await sb.rpc('staff_remove_offer', { p_offer: t.dataset.id });
    if (error) { flash(error.message, true); return load(); }
    await load(); if (S.ui.mb) mbLoad(S.ui.mb.id);
    return flash(`Offer to ${data} taken back. They can't accept it any more.`);
  }
  if (act === 'mb-reoffer') {
    const { data, error } = await sb.rpc('staff_reoffer', { p_booking: S.ui.sel, p_person: t.dataset.id });
    if (error) return flash(error.message, true);
    delete S.ui.pick[t.dataset.id]; await load(); return flash(`Offered again to ${data}.`);
  }
  if (!b) return;
  if (act === 'mb-mode') { M.mode = t.dataset.mode || null; M.person = t.dataset.id || null; if (!M.mode) M.vals = {}; return draw(); }
  if (act === 'mb-redraw') return draw();
  if (act === 'mb-why') { mbDefaults(); return draw(); }
  const run = async (fn, args) => { M.busy = true; draw(); const r = await sb.rpc(fn, args); M.busy = false; if (r.error) { draw(); flash(r.error.message, true); return null; } M.mode = null; M.vals = {}; return r.data; };
  if (act === 'mb-note-add') {
    const text = mbv('mb-team').trim(); if (!text) return flash('Type a note first.', true);
    const { error } = await sb.rpc('staff_add_note', { p_booking: b.id, p_note: text }); if (error) return flash(error.message, true);
    // empty the box on the page as well, or the redraw would keep the text
    M.vals['mb-team'] = ''; const box = root.querySelector('#mb-team'); if (box) box.value = '';
    await mbLoad(b.id); if (S.ui.tab === 'notes') loadNotes();
    return flash('Note added.');
  }
  if (act === 'mb-cancel-go') {
    const why = mbv('mb-why'), rest = mbv('mb-scope') === 'rest' && !!b.series_id; if (!why) return flash('Choose why it is being cancelled.', true);
    const p = { reason: why, note: mbv('mb-note'), scope: rest ? 'rest' : 'one', charge: !!mbv('mb-charge'), pay: rest ? !!mbv('mb-payall') : ((M.terms && M.terms.pay) || []).filter(x => mbv('mb-pay-' + x.id)).map(x => x.id) };
    const r = await run('staff_cancel_booking', { p_booking: b.id, p }); if (!r) return;
    S.ui.serEdit = null; await load(); mbLoad(b.id);
    return flash(`${r.cancelled === 1 ? b.reference + ' is' : r.cancelled + ' sessions are'} cancelled.${Number(r.charge) ? ` Client charged ${gbp2d(r.charge)}.` : ' No charge to the client.'}${Number(r.pay) ? ` Interpreter pay ${gbp2d(r.pay)}.` : ''}`);
  }
  if (act === 'mb-remove-go') {
    const why = mbv('mb-rwhy'), person = M.person; if (!why) return flash('Choose why they are coming off.', true);
    const r = await run('staff_remove_person', { p_booking: b.id, p_person: person, p: { reason: why, note: mbv('mb-note'), pay: why === 'swapped' && !!mbv('mb-rpay'), tell_client: !!mbv('mb-tell') } }); if (!r) return;
    S.ui.sel = b.id; S.ui.pick = {}; await load(); mbLoad(b.id);
    return flash(`${r.name} is off ${b.reference}.${Number(r.pay) ? ` They'll be paid ${gbp2d(r.pay)}.` : ''} It's in Bookings awaiting cover: choose Find someone.`);
  }
  if (act === 'mb-ts') { ['mb-ws', 'mb-we', 'mb-wb'].forEach(k => delete M.vals[k]); return draw(); }
  if (act === 'mb-pw') { delete M.vals['mb-pa']; return draw(); }
  if (act === 'mb-time-go') {
    if (!mbv('mb-date') || !mbv('mb-start')) return flash('Choose a date and a start time.', true);
    const r = await run('staff_change_time', { p_booking: b.id, p: { start_date: mbv('mb-date'), start_time: mbv('mb-start'), duration_minutes: Number(mbv('mb-len')), keep: !!mbv('mb-keep'), note: mbv('mb-note') } }); if (!r) return;
    if (S.ui.est) delete S.ui.est[b.id];
    await load(); mbLoad(b.id);
    return flash(`${b.reference} moved.${r.asked.length ? ` ${r.asked.join(' and ')} asked to accept again.` : ''}${r.resent ? ` ${r.resent} open offer${r.resent > 1 ? 's' : ''} sent again.` : ''}${r.dropped.length ? ` The offer to ${r.dropped.join(' and ')} couldn't go out again, so check it.` : ''}`);
  }
  if (act === 'mb-worked-go') {
    const r = await run('staff_change_worked', { p_ts: t.dataset.id, p: { start_time: mbv('mb-ws'), end_time: mbv('mb-we'), break_minutes: mbv('mb-wb') || '0', note: mbv('mb-note') } }); if (!r) return;
    await load(); mbLoad(b.id);
    return flash(`Now ${hmin(r.worked)} worked and ${hmin(r.billed)} billed: charge ${gbp2d(r.charge)}, pay ${gbp2d(r.pay)}.`);
  }
  if (act === 'mb-price-go') {
    const [side, person] = t.dataset.id.split(':'), off = !!t.dataset.off, amount = mbv('mb-pa');
    if (!off && amount === '') return flash('Enter the total for the session.', true);
    if (!off && mbv('mb-note').trim().length < 5) return flash('Give a reason: it goes in the history.', true);
    const r = await run('staff_set_price', { p_booking: b.id, p: { side, person: person || null, amount: off ? null : amount, reason: mbv('mb-note') } }); if (r === null && S.ui.mb.mode) return;
    if (S.ui.est) delete S.ui.est[b.id];
    await load(); mbLoad(b.id);
    return flash(off ? 'Back to the normal rate.' : 'One-off price saved.');
  }
  if (act === 'mb-undo-go') {
    const r = await run('staff_undo_cancel', { p_booking: b.id, p_keep: !!t.dataset.keep }); if (!r) return;
    if (r.status !== 'confirmed') S.ui.sel = b.id;
    await load(); mbLoad(b.id);
    return flash(`${b.reference} is back${r.status === 'confirmed' ? ' and confirmed' : ' in Bookings awaiting cover'}.`);
  }
}

// ---- Calendar (day, week, month) and the list of every team note (supabase/migrations/team_notes.sql) ----
// Bookings are placed by their UK date and start time as saved, so it reads the same on a computer in another time zone.
const CAL_TONE = { need: ['#fdf0d5', '#e8a317', 'Needs an interpreter'], offered: ['#dfeaf8', '#004899', 'Offered'], confirmed: ['#dcf3e6', '#1a9e5c', 'Confirmed'], sheet: ['#ece5fb', '#6b46c1', 'Timesheet in'], done: ['#e9eef6', '#7a8aa5', 'Done'], cancelled: ['#fbe0e0', '#d43b3b', 'Cancelled'] };
const calTone = b => b.status === 'cancelled' ? 'cancelled' : b.status === 'timesheet_in' ? 'sheet' : ['completed', 'invoiced', 'paid'].includes(b.status) ? 'done' : b.status === 'offered' ? 'offered' : NEED(b) > 0 ? 'need' : 'confirmed';
const isoDay = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const calMins = b => { const m = /^(\d{1,2}):(\d{2})/.exec(b.start_time || ''); return m ? +m[1] * 60 + +m[2] : null; };
const calEnd = b => { const m = calMins(b); if (m == null) return ''; const e = (m + (b.duration_minutes || 60)) % 1440; return String(Math.floor(e / 60)).padStart(2, '0') + ':' + String(e % 60).padStart(2, '0'); };
const calUi = () => S.ui.cal || (S.ui.cal = { view: window.innerWidth < 700 ? 'day' : 'week', date: isoDay(new Date()), client: '', person: '', off: false });
const monday = d => addDays(d, -((d.getDay() + 6) % 7));
function calRange(C) {
  const d = pd(C.date);
  if (C.view === 'day') return [d, d];
  if (C.view === 'week') return [monday(d), addDays(monday(d), 6)];
  const first = new Date(d.getFullYear(), d.getMonth(), 1), last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return [monday(first), addDays(monday(last), 6)];
}
// client filter values: "o:" + organisation, or "c:" + person
function calList(D, C) {
  const k = C.client.slice(0, 1), v = C.client.slice(2);
  return D.bookings.filter(b => b.start_date && (C.off || b.status !== 'cancelled')
    && (!v || (k === 'o' ? b.organisation === v : b.client_name === v || b.deaf_person_name === v))
    && (!C.person || (C.person === 'none' ? OPEN(b) : onJob(b, C.person))));
}
function calChip(b, short, fill) {
  const [bg, line, text] = CAL_TONE[calTone(b)], off = b.status === 'cancelled', names = [b.interpreter_name, b.coworker_name].filter(Boolean).join(' + '), client = b.client_name || b.deaf_person_name || b.reference;
  const people = names ? esc(names) + (calTone(b) === 'need' ? ' (needs co-worker)' : '') : off ? '' : 'Nobody booked';
  return `<button data-act="mb-open" data-id="${b.id}" title="${esc([b.reference, text, client, names].filter(Boolean).join(' · '))}" style="display:block;width:100%;text-align:left;font-weight:500;font-size:12px;line-height:1.35;padding:${short ? '3px 6px' : '6px 8px'};${fill ? 'height:100%' : 'margin-top:4px'};border-radius:7px;background:${bg};color:#04193f;border-left:4px solid ${line};overflow:hidden;overflow-wrap:anywhere">
    ${short ? `<span style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis${off ? ';text-decoration:line-through' : ''}"><b>${esc(b.start_time || '')}</b> ${esc(client)}</span>`
      : `<b${off ? ' style="text-decoration:line-through"' : ''}>${esc(b.start_time || 'No time')}${calEnd(b) ? '–' + calEnd(b) : ''}</b><br>${esc(client)}<br><span style="color:#44546f">${[people, b.service === 'onsite' ? esc(b.town || b.postcode || 'In person') : svc(b.service)].filter(Boolean).join(' · ')}</span>`}</button>`;
}
// one day against the clock: bookings at the same time sit side by side
function calDay(list) {
  const timed = list.filter(b => calMins(b) != null), none = list.filter(b => calMins(b) == null), H = 64;
  const from = Math.min(8, ...timed.map(b => Math.floor(calMins(b) / 60))), to = Math.min(24, Math.max(18, ...timed.map(b => Math.ceil((calMins(b) + (b.duration_minutes || 60)) / 60))));
  const placed = []; let run = [], end = -1;
  // each run of overlapping bookings shares the width equally
  const close = () => { const n = Math.max(1, ...run.map(x => x.lane + 1)); run.forEach(x => { x.of = n; }); placed.push(...run); run = []; };
  timed.forEach(b => {
    const s = calMins(b), e = s + Math.max(60, b.duration_minutes || 60);
    if (s >= end) { close(); end = -1; }
    let lane = 0; while (run.some(x => x.lane === lane && x.e > s)) lane++;
    run.push({ b, s, e, lane }); end = Math.max(end, e);
  });
  close();
  const lanes = Math.max(1, ...placed.map(x => x.of));
  return `${none.length ? `<div style="max-width:420px">${none.map(b => calChip(b)).join('')}</div>` : ''}${list.length ? '' : '<div class="empty">No bookings this day.</div>'}
    ${timed.length ? `<div style="overflow-x:auto;margin-top:10px"><div style="position:relative;height:${(to - from) * H + 10}px;min-width:${52 + lanes * 130}px">
      ${Array.from({ length: to - from + 1 }, (_, i) => `<div style="position:absolute;top:${i * H}px;left:0;right:0;border-top:1px solid #e2e8f2"><span class="small muted" style="position:absolute;top:2px;left:0">${String(from + i).padStart(2, '0')}:00</span></div>`).join('')}
      <div style="position:absolute;top:0;bottom:0;left:52px;right:0">${placed.map(x => `<div class="cal-slot" style="position:absolute;top:${(x.s - from * 60) / 60 * H}px;height:${(x.e - x.s) / 60 * H - 2}px;left:${100 * x.lane / x.of}%;width:calc(${100 / x.of}% - 4px)">${calChip(x.b, false, true)}</div>`).join('')}</div></div></div>` : ''}`;
}
function calCard(D) {
  const C = calUi(), [a, z] = calRange(C), d = pd(C.date), tdy = isoDay(new Date()), phone = window.innerWidth < 700, month = C.view === 'month';
  const by = {}; calList(D, C).sort((x, y) => (calMins(x) ?? -1) - (calMins(y) ?? -1)).forEach(b => (by[b.start_date] = by[b.start_date] || []).push(b));
  const days = []; for (let x = a; x <= z; x = addDays(x, 1)) days.push(isoDay(x));
  const inView = month ? days.filter(k => k.slice(0, 7) === C.date.slice(0, 7)) : days, shown = inView.reduce((n, k) => n + (by[k] || []).length, 0);
  const title = C.view === 'day' ? d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) : month ? d.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })
    : `${a.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} to ${z.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`;
  const uniq = f => [...new Set(D.bookings.flatMap(f).filter(Boolean))].sort((x, y) => x.localeCompare(y)), opt = (v, l, cur) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`;
  const team = D.interpreters.map(p => [p.id, nbPerson(p) || p.email || '']).sort((x, y) => x[1].localeCompare(y[1]));
  const dayHead = k => `<button data-act="cal-day" data-id="${k}" title="Open this day" style="background:${k === tdy ? '#E6007E' : 'transparent'};color:${k === tdy ? '#fff' : '#04193f'};padding:2px 8px;font-size:12px;border-radius:99px">${month ? pd(k).getDate() : fdate(k)}</button>`;
  let body;
  if (C.view === 'day') body = calDay(by[C.date] || []);
  else if (phone) { // no room for seven columns: a list of the days that have something on
    body = inView.filter(k => by[k]).map(k => `<div style="margin-top:12px"><b>${pd(k).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}</b>${k === tdy ? ' <span class="b m">Today</span>' : ''}${by[k].map(b => calChip(b)).join('')}</div>`).join('') || `<div class="empty">No bookings this ${C.view}.</div>`;
  } else {
    const max = 4, line = '1px solid #e2e8f2';
    body = `<div style="overflow-x:auto;margin-top:10px"><div style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));border-top:${line};border-left:${line};min-width:${month ? 760 : 880}px">
      ${month ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(x => `<div class="small muted" style="padding:6px 8px;border-right:${line};border-bottom:${line}"><b>${x}</b></div>`).join('') : ''}
      ${days.map(k => { const L = by[k] || [], out = month && k.slice(0, 7) !== C.date.slice(0, 7), cut = month && L.length > max ? max - 1 : L.length;
        return `<div style="padding:6px;min-width:0;min-height:${month ? 104 : 320}px;border-right:${line};border-bottom:${line};background:${out ? '#f6f8fc' : '#fff'}">${dayHead(k)}${L.slice(0, cut).map(b => calChip(b, month)).join('')}${L.length > cut ? `<button class="sm sec" data-act="cal-day" data-id="${k}" style="margin-top:4px;padding:2px 8px">+${L.length - cut} more</button>` : ''}</div>`; }).join('')}</div></div>`;
  }
  return `<div class="card" id="cal-card" style="margin-top:16px"><div class="row" style="justify-content:space-between;gap:10px"><div class="row" style="gap:8px"><button class="sm sec" data-act="cal-go" data-id="-1" aria-label="Earlier">‹</button><button class="sm sec" data-act="cal-today">Today</button><button class="sm sec" data-act="cal-go" data-id="1" aria-label="Later">›</button><h2 style="margin:0 0 0 6px">${title}</h2></div>
      <div class="row" style="gap:8px"><input id="cal-date" type="date" data-change="cal-jump" value="${C.date}" aria-label="Go to a date"><div class="seg">${[['day', 'Day'], ['week', 'Week'], ['month', 'Month']].map(([k, l]) => `<button class="${C.view === k ? 'on' : ''}" data-act="cal-view" data-id="${k}">${l}</button>`).join('')}</div></div></div>
    <div class="row" style="gap:8px 12px;margin-top:12px"><select data-change="cal-client" aria-label="Client" style="width:260px;max-width:100%"><option value="">All clients</option><optgroup label="Organisations">${uniq(b => [b.organisation]).map(v => opt('o:' + v, v, C.client)).join('')}</optgroup><optgroup label="People">${uniq(b => [b.client_name, b.deaf_person_name]).map(v => opt('c:' + v, v, C.client)).join('')}</optgroup></select>
      <select data-change="cal-person" aria-label="Interpreter" style="width:260px;max-width:100%"><option value="">All interpreters</option>${opt('none', 'Still needs someone', C.person)}${team.map(([v, l]) => opt(v, l, C.person)).join('')}</select>
      <label class="small"><input type="checkbox" data-change="cal-off" ${C.off ? 'checked' : ''}> Show cancelled</label>${C.client || C.person ? '<button class="sm sec" data-act="cal-clear">Clear filters</button>' : ''}<span class="small muted">${shown} booking${shown === 1 ? '' : 's'}</span></div>
    <div class="row small" style="gap:4px 14px;margin-top:10px">${Object.entries(CAL_TONE).filter(([k]) => k !== 'cancelled' || C.off).map(([, [bg, edge, l]]) => `<span><i style="display:inline-block;width:12px;height:12px;border-radius:3px;vertical-align:-2px;margin-right:5px;background:${bg};border-left:4px solid ${edge}"></i>${l}</span>`).join('')}</div>
    ${body}</div>`;
}
async function loadNotes() {
  const { data, error } = await sb.from('booking_log').select('*').not('note', 'is', null).order('at', { ascending: false }).limit(500);
  S.ui.notes = error ? { error: error.message } : data || []; draw();
}
function notesCard(D) {
  const N = S.ui.notes, s = (S.ui.notesq || '').trim().toLowerCase(), by = S.ui.notesBy || '', ref = Object.fromEntries(D.bookings.map(b => [b.id, b]));
  let body = '<p class="muted">Loading…</p>';
  if (N && N.error) body = `<div class="msg err">Couldn't load the notes: ${esc(N.error)}</div>`;
  else if (N) {
    const rows = N.filter(l => { const b = ref[l.booking_id] || {}; return (!by || l.by_name === by) && (!s || [l.note, l.by_name, b.reference, b.client_name, b.deaf_person_name, b.organisation, b.interpreter_name].some(v => String(v || '').toLowerCase().includes(s))); });
    body = rows.map(l => { const b = ref[l.booking_id];
      return `<div style="border-top:1px solid #eef2f8;padding:10px 0"><div class="row" style="justify-content:space-between;gap:8px"><div class="small"><b>${esc(l.by_name || 'Staff')}</b> <span class="muted">· ${noteAt(l.at)}</span>${l.action === 'cancelled' ? ' <span class="b r">When cancelling</span>' : l.action === 'person_removed' ? ' <span class="b a">When taking someone off</span>' : ''}</div><div>${b ? `<button class="sm sec" data-act="mb-open" data-id="${b.id}">Open booking</button>` : ''}${noteDel(l)}</div></div>
      <div style="white-space:pre-wrap;margin-top:2px">${esc(l.note)}</div>${b ? `<div class="small muted">${esc(b.reference)} · ${esc(b.client_name || b.deaf_person_name || '')} · ${when(b)}</div>` : ''}</div>`; }).join('') + (N.length === 500 ? '<p class="muted small">Showing the latest 500 notes.</p>' : '');
    if (!rows.length) body = `<div class="empty">${N.length ? 'No notes match.' : 'No team notes yet. Open a booking and add one under Team notes.'}</div>`;
  }
  const names = Array.isArray(N) ? [...new Set(N.map(l => l.by_name).filter(Boolean))].sort() : [];
  return `<div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between"><div><h2 style="margin:0">Team notes</h2><div class="muted small">Every note on every booking, newest first. Only staff can see them.</div></div>
    <div class="row" style="gap:8px"><input id="cal-notesq" type="search" data-change="cal-notesq" placeholder="Search notes" aria-label="Search notes" value="${esc(S.ui.notesq || '')}"><select data-change="cal-notesby" aria-label="Written by"><option value="">Everyone</option>${names.map(n => `<option ${n === by ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div></div><div style="margin-top:10px">${body}</div></div>`;
}
async function CAL_ACT(act, t) {
  const C = calUi();
  if (act === 'cal-tab') { S.ui.tab = t.dataset.id; S.ui.mb = null; root.scrollTop = 0; draw(); if (t.dataset.to) root.querySelector('#' + t.dataset.to)?.scrollIntoView({ block: 'start' }); if (S.ui.tab === 'notes') loadNotes(); return; }
  if (act === 'cal-view') { C.view = t.dataset.id; return draw(); }
  if (act === 'cal-day') { C.view = 'day'; C.date = t.dataset.id; return draw(); }
  if (act === 'cal-today') { C.date = isoDay(new Date()); return draw(); }
  if (act === 'cal-jump') { if (t.value) C.date = t.value; return draw(); }
  if (act === 'cal-go') { const n = Number(t.dataset.id), d = pd(C.date); C.date = isoDay(C.view === 'month' ? new Date(d.getFullYear(), d.getMonth() + n, 1) : addDays(d, C.view === 'week' ? 7 * n : n)); return draw(); }
  if (act === 'cal-client') { C.client = t.value; return draw(); }
  if (act === 'cal-person') { C.person = t.value; return draw(); }
  if (act === 'cal-off') { C.off = t.checked; return draw(); }
  if (act === 'cal-clear') { C.client = C.person = ''; return draw(); }
  if (act === 'cal-notesq') { S.ui.notesq = t.value; return draw(); }
  if (act === 'cal-notesby') { S.ui.notesBy = t.value; return draw(); }
  if (act === 'cal-note-del') {
    if (!confirm('Delete this note?')) return;
    const { error } = await sb.rpc('staff_delete_note', { p_id: t.dataset.id }); if (error) return flash(error.message, true);
    if (S.ui.mb) mbLoad(S.ui.mb.id);
    if (S.ui.tab === 'notes') loadNotes();
    return flash('Note deleted.');
  }
}
