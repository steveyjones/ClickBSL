// ===== Client portal =====
async function LOAD() {
  const V = await subjectFor(['client', 'booker']);
  if (!V.subject) return { V, subj: null, bookings: [], funding: [] };
  const me = V.subject.id;
  const [bookings, funding] = await Promise.all([
    q(sb.from('my_bookings').select('*').or(`client_id.eq.${me},booker_id.eq.${me}`).order('starts_at', { ascending: false })),
    q(sb.from('funding_accounts').select('*').eq('holder_id', me).order('end_date', { ascending: false })),
  ]);
  const ids = bookings.map(b => b.id);
  const sheets = ids.length ? await q(sb.from('timesheets').select('id, booking_id, start_time, end_time, worked_minutes, status, submitted_at').in('booking_id', ids).in('status', ['submitted'])) : [];
  const series = bookings.some(b => b.series_id) ? await sb.from('booking_series').select('*').in('id', [...new Set(bookings.map(b => b.series_id).filter(Boolean))]).then(r => r.data || [], () => []) : [];
  const [invoices, info] = await Promise.all([
    q(sb.from('invoices').select('*').eq('person_id', me).in('status', ['sent', 'part_paid', 'paid']).order('issue_date', { ascending: false }).limit(24)),
    sb.rpc('invoice_pay_info').then(r => r.data || {}),
  ]);
  const support = await supportData(V.viewAs ? me : S.me.id);
  return { V, subj: V.subject, bookings, funding, sheets, invoices, info, series, support };
}

function VIEW(D) {
  if (!D.subj) return viewAsBar(D.V, 'client') + '<div class="card"><div class="empty">No clients on file yet.</div></div>';
  const now = new Date();
  const up = D.bookings.filter(b => b.status !== 'cancelled' && (!endOf(b) || endOf(b) >= now)).reverse();
  const past = D.bookings.filter(b => !up.includes(b)).slice(0, 25);
  const t0 = today(), mStart = new Date(t0.getFullYear(), t0.getMonth(), 1);
  const monthMins = D.bookings.filter(b => b.status !== 'cancelled' && startOf(b) && startOf(b) >= mStart && startOf(b) < now).reduce((s, b) => s + (b.actual_minutes || b.duration_minutes || 0), 0);
  const act = D.funding.filter(f => ['active', 'low'].includes(f.status));
  const left = act.reduce((s, f) => s + Number(f.amount_remaining || 0), 0);
  // roughly how much support is left: money free to book ÷ the award's hourly rate (one interpreter)
  const hoursLeft = f => { const v = fundAvail(f), r = Number(f.hourly_rate || 0); return f.award_amount != null && v != null && r > 0 ? Math.max(0, Math.floor(v / r)) : null; };
  const hLeft = act.map(hoursLeft).filter(h => h != null), hSum = hLeft.reduce((s, h) => s + h, 0);
  const C = S.ui.cancel;
  // Access to Work clients see "Access to Work budget"; anyone paying another way still sees "Funding"
  const atw = f => f.funding_type === 'atw', allAtw = D.funding.length > 0 && D.funding.every(atw), budget = allAtw ? 'Access to Work budget' : 'Funding';

  const sOf = b => (D.series || []).find(s => s.id === b.series_id);
  const laterCount = b => D.bookings.filter(x => x.series_id === b.series_id && (x.series_index || 0) >= (b.series_index || 0) && !['cancelled', 'in_progress', 'completed', 'timesheet_in', 'invoiced', 'paid'].includes(x.status)).length;
  const row = (b, canCancel) => `<tr><td><b>${when(b)}</b><div class="muted small">${hrs(b.duration_minutes)} · ${esc(b.reference)}</div>${b.series_id ? `<div>${seriesTag(b, sOf(b))}</div>` : ''}</td>
    <td>${svc(b.service)} · ${who(b)}<div class="muted small">${where(b)}</div></td>
    <td>${b.interpreter_name ? esc(b.interpreter_name) + (b.coworker_name ? ' + ' + esc(b.coworker_name) : '') : '<span class="muted">Being arranged</span>'}${b.meeting_link && canCancel && b.status !== 'cancelled' ? `<div><a href="${esc(b.meeting_link)}" target="_blank" rel="noopener">Join link</a></div>` : ''}</td>
    <td>${!canCancel && ['confirmed', 'in_progress'].includes(b.status) && startOf(b) && startOf(b) < now ? '<span class="b">Finished</span>' : badge(b.status)}</td>
    <td style="text-align:right;white-space:nowrap">${canCancel && amendable(b) ? `<button class="sm" data-act="am-open" data-id="${b.id}">Change</button> ` : ''}${canCancel && !['completed', 'timesheet_in', 'invoiced', 'paid'].includes(b.status) ? `<button class="sm sec" data-act="cancel" data-id="${b.id}">Cancel</button>` : ''}${!canCancel && b.status !== 'cancelled' && startOf(b) && startOf(b) < now ? feedbackRow(b, D.support) : ''}</td></tr>
    ${canCancel && S.ui.amend && S.ui.amend.id === b.id ? amendForm(b, 5) : ''}
    ${S.ui.fb === b.id && !canCancel ? feedbackForm(b, D.support) : ''}
    ${C === b.id ? `<tr><td colspan="5"><div class="msg">${startOf(b) && startOf(b) - now < 48 * 36e5 ? '<b>This booking is within 48 hours. If an interpreter is already booked, a late-cancellation charge applies.</b><br>' : ''}
      <div class="row"><input id="cx-reason" placeholder="Reason (optional)" style="flex:1;min-width:200px"><button class="sm mag" data-act="confirm-cancel" data-id="${b.id}">${b.series_id ? 'Cancel just this session' : 'Yes, cancel booking'}</button>${b.series_id && laterCount(b) > 1 ? `<button class="sm mag" data-act="confirm-cancel-series" data-id="${b.id}">Cancel this and the ${laterCount(b) - 1} after it</button>` : ''}<button class="sm sec" data-act="keep">Keep it</button></div>
      ${b.series_id ? `<div class="muted small" style="margin-top:6px">This is part of a repeating booking (${esc((REPEAT_LABEL[b.repeats] || '').toLowerCase())}, ${esc(seriesUntil(sOf(b)))}). Cancelling this and the later sessions stops the repeats.</div>` : ''}</div></td></tr>` : ''}`;

  return viewAsBar(D.V, 'client') + `<div class="row" style="justify-content:space-between"><div><h1>Hi ${esc(D.subj.first_name || '')}</h1><div class="muted">Your ClickBSL bookings and ${allAtw ? budget : 'funding'}</div></div>
    <div class="row" style="gap:8px"><a class="btn mag" href="#sup-card" style="background:#E5007D;color:#fff" onclick="document.getElementById('sup-card').scrollIntoView({behavior:'smooth'});return false">🤟 Help in BSL</a>${BOOK_URL ? `<a class="btn" href="${esc(BOOK_URL)}" style="background:#E6007E">Book support</a>` : ''}</div></div>
  ${EMERGENCY_999}
  <div class="tiles">
    ${tile('Upcoming bookings', up.length, up[0] ? 'next: ' + fdate(up[0].start_date) : '')}
    ${tile('This month', hrs(monthMins), 'of support so far')}
    ${tile(budget + ' left', act.length ? gbp(left) : '–', act.length ? (hLeft.length ? 'about ' + num(hSum) + ' hour' + (hSum === 1 ? '' : 's') + ' of support' : act.length + ' active award' + (act.length > 1 ? 's' : '')) : 'no funding on file', act.some(f => fundAlert(f)) ? 'a' : act.length ? 'g' : '')}
  </div>
  ${(D.sheets || []).length ? `<div class="card" style="border-color:#E6007E"><h2>Please confirm these sessions</h2><p class="muted small">Your interpreter has sent their times. Let us know they're right.</p><table>
    ${D.sheets.map(t => { const b = D.bookings.find(x => x.id === t.booking_id) || {}; return `<tr><td><b>${when(b)}</b><div class="muted small">${esc(b.reference || '')}</div></td><td>${esc(b.interpreter_name || '')}</td><td>${t.start_time ? esc(t.start_time) + '–' + esc(t.end_time) : ''}<div class="muted small">${hmin(t.worked_minutes)}</div></td>
      <td style="text-align:right;white-space:nowrap">${S.ui.query === t.id ? `<input id="q-note" placeholder="What's wrong?" style="width:180px"> <button class="sm mag" data-act="ts-query-go" data-id="${t.id}">Send</button>` : `<button class="sm" data-act="ts-ok" data-id="${t.id}">Confirm</button> <button class="sm sec" data-act="ts-query" data-id="${t.id}">Something's wrong</button>`}</td></tr>`; }).join('')}</table></div>` : ''}
  <div class="card"><h2>Upcoming</h2>${up.length ? `<table><tr><th>When</th><th>Support</th><th>Interpreter</th><th>Status</th><th></th></tr>${up.map(b => row(b, true)).join('')}</table>` : '<div class="empty">No upcoming bookings.</div>'}</div>
  ${supportCard(D.support)}
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>${budget}</h2>${D.funding.length ? D.funding.map(f => { const a = fundAlert(f); return `<div style="margin-bottom:16px"><div class="row" style="justify-content:space-between"><b>${esc(label(f.funding_type) === 'Atw' ? 'Access to Work' : label(f.funding_type))}${f.atw_reference ? ' · ' + esc(f.atw_reference) : ''}</b>${badge(f.status)}</div>
      <div class="bar" style="margin:8px 0"><i style="width:${funded(f)}%;background:${funded(f) >= 90 ? '#E5007D' : '#021A3F'}"></i></div>
      <div class="small muted">${f.award_amount ? `${gbp(f.amount_used)} used of ${gbp(f.award_amount)} · <b>${gbp(f.amount_remaining)} left</b>` : f.minutes_allowance ? `${num(f.minutes_used)} of ${num(f.minutes_allowance)} minutes used` : ''} · ends ${fdatey(f.end_date)}</div>
      ${fundHeld(f) ? `<div class="small muted">${fundHeld(f)}</div>` : ''}
      ${hoursLeft(f) != null ? `<div class="small" style="margin-top:4px"><b>About ${num(hoursLeft(f))} more hour${hoursLeft(f) === 1 ? '' : 's'} of support</b> <span class="muted">with one interpreter, at your award rate of ${gbp(f.hourly_rate)} an hour. Sessions over an hour with two interpreters use it twice as fast.</span></div>` : ''}
      ${a === 'overbooked' ? '<div class="msg small">Your booked sessions need more than your ' + (atw(f) ? 'Access to Work budget' : 'funding') + ' has left. We\'ll be in touch, or contact us to talk it through.</div>' : ''}
      ${a === 'ending' ? '<div class="msg small">Your award ends soon. Start your renewal with Access to Work now so support isn\'t interrupted.</div>' : a === 'low' ? '<div class="msg small">Your ' + (atw(f) ? 'Access to Work budget' : 'funding') + ' is running low. Talk to us or Access to Work about topping it up.</div>' : ''}</div>`; }).join('') : '<div class="empty">No funding on file.</div>'}</div>
    <div class="card"><h2>Past and cancelled</h2>${past.length ? `<table><tr><th>When</th><th>Support</th><th>Interpreter</th><th>Status</th><th></th></tr>${past.map(b => row(b, false)).join('')}</table>` : '<div class="empty">Nothing yet.</div>'}</div>
  </div>${(D.invoices || []).length ? invoicesCard(D.invoices, D.info) : ''}${contactPrefCard(D.subj)}`;
}

async function ACT(act, t) {
  if (await amendAct(act, t)) return;
  if (act === 'pref-save') return savePref();
  if (act === 'ts-ok' || act === 'ts-query-go') {
    const ok = act === 'ts-ok';
    const { error } = await sb.rpc('confirm_timesheet', { p_ts: t.dataset.id, p_ok: ok, p_note: ok ? null : (root.querySelector('#q-note')?.value || '') });
    if (error) return flash(error.message, true);
    S.ui.query = null; await load(); return flash(ok ? 'Thanks, session confirmed.' : "Thanks, we'll look into it and get back to you.");
  }
  if (act === 'inv-view') { const i = S.data.invoices.find(x => x.id === t.dataset.id); if (i) printDoc('Invoice ' + (i.invoice_number || ''), invoiceDoc(i, S.data.info)); return; }
  if (act === 'ts-query') { S.ui.query = t.dataset.id; return draw(); }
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
}
