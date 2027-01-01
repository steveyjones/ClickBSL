// ===== Interpreter portal DEMO =====
// Built by build.py into pages/interpreter-demo.html: the real interpreter portal (src/lsp.js) with sample
// data and no sign-in. Nothing here talks to Supabase: `sb` is a stub, LOAD returns sample data and ACT
// changes it in the browser only. Refreshing the page starts again.
delete GUIDES_FOR.lsp; // the staff guides aren't for the public
const DEMO_ME = { id: 'demo-jo', first_name: 'Jo', last_name: 'Demo', email: 'jo@example.com', roles: ['interpreter'], professions: ['interpreter'], interpreter_level: 'RSLI', services: ['onsite', 'remote'], on_demand_online: false, contact_preference: 'email', phone: '' };
function demoData() {
  const iso = n => { const d = addDays(today(), n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const bk = (id, n, time, mins, o) => { const start_date = iso(n); return Object.assign({ id, reference: 'CBSL-' + id.toUpperCase(), start_date, start_time: time, starts_at: new Date(start_date + 'T' + time + ':00').toISOString(), duration_minutes: mins, support_type: 'interpreter', interpreters_needed: 1, status: 'confirmed', interpreter_id: DEMO_ME.id }, o); };
  const offerB = [
    bk('d4e1a2', 3, '10:00', 120, { service: 'onsite', appointment_type: 'medical', booking_purpose: 'hospital', town: 'Exeter', postcode: 'EX2 5DW', status: 'offered', interpreter_id: null }),
    bk('d4e1b7', 6, '14:00', 60, { service: 'remote', platform: 'teams', appointment_type: 'work', booking_purpose: 'meeting', summary: 'Team meeting', status: 'offered', interpreter_id: null }),
    bk('d4e1c3', 9, '09:30', 240, { service: 'onsite', appointment_type: 'work', booking_purpose: 'training', summary: 'Health and safety course', town: 'Plymouth', postcode: 'PL4 8AA', interpreters_needed: 2, status: 'offered', interpreter_id: null }),
  ];
  const jobs = [
    bk('c71f20', -2, '11:00', 90, { service: 'onsite', appointment_type: 'medical', booking_purpose: 'gp', deaf_person_name: 'Client A', town: 'Truro', postcode: 'TR1 2AB', address: 'Health Centre, Truro', ask_for: 'Reception' }),
    bk('c71f31', -1, '15:00', 60, { service: 'remote', platform: 'zoom', appointment_type: 'work', booking_purpose: 'interview', deaf_person_name: 'Client B', organisation: 'Example Ltd' }),
    bk('c71f45', 1, '09:00', 120, { service: 'onsite', appointment_type: 'education', booking_purpose: 'lesson', deaf_person_name: 'Client C', organisation: 'Example College', town: 'Exeter', postcode: 'EX1 1AA', address: 'Room 4, Example College', ask_for: 'Student services' }),
    bk('c71f58', 2, '13:30', 60, { service: 'remote', platform: 'clickbsl_video', appointment_type: 'work', booking_purpose: 'appraisal', deaf_person_name: 'Client D', organisation: 'Example Council' }),
    bk('c71f62', 12, '10:00', 180, { service: 'onsite', appointment_type: 'other', booking_purpose: 'event', deaf_person_name: 'Client E', town: 'Bristol', postcode: 'BS1 4DJ', address: 'Example Hall' }),
  ];
  const offers = offerB.map((b, i) => ({ id: 'o' + i, booking: b }));
  const offerPay = { o0: { pay: 70, billable_minutes: 120, pay_rate: 35, mileage_rate: 0.45 }, o1: { pay: 35, billable_minutes: 60, pay_rate: 35 }, o2: { pay: 140, billable_minutes: 240, pay_rate: 35, mileage_rate: 0.45 } };
  const sheets = [{ id: 't1', booking_id: 'x1', status: 'approved', start_time: '10:00', end_time: '12:00', worked_minutes: 120, break_minutes: 0, miles: 14, expenses: [{ kind: 'parking', amount: 4.5 }], quote: { payout: 76.8 }, booking: { reference: 'CBSL-B19E04', start_date: iso(-9), client_name: 'Client F' } },
    { id: 't2', booking_id: 'x2', status: 'submitted', start_time: '14:00', end_time: '15:30', worked_minutes: 90, break_minutes: 0, miles: 0, expenses: [], quote: { payout: 52.5 }, booking: { reference: 'CBSL-B19E11', start_date: iso(-5), client_name: 'Client G' } }];
  const m = new Date(today().getFullYear(), today().getMonth() - 1, 28);
  const stmts = [{ id: 's1', statement_no: 'SB-DEMO-0001', issued_at: m.toISOString(), status: 'paid', subtotal: 412.3, vat: 0, total: 412.3,
    lines: [{ date: iso(-30), reference: 'CBSL-A10B01', service: 'onsite', start_time: '09:00', end_time: '11:00', minutes: 120, miles: 22, amount: 79.9 }, { date: iso(-27), reference: 'CBSL-A10B07', service: 'remote', start_time: '13:00', end_time: '14:00', minutes: 60, amount: 35 }] }];
  return { V: { subject: DEMO_ME, viewAs: false, people: [] }, subj: Object.assign({}, DEMO_ME, { nrcpd_expiry: iso(300), dbs_expiry: iso(21), insurance_expiry: iso(190), self_bill_agreed_at: null }),
    offers, offerPay, jobs, avail: [], sheets, docs: [], stmts, live: { queue: [], active: null }, bank: { account_name: 'J Demo', sort: '••-••-56', account: '••••5678', updated_at: m.toISOString() } };
}
let DEMO = null;
LOAD = async () => { if (!DEMO) DEMO = demoData(); return DEMO; };
const demoNote = '<div class="msg" style="background:#eef4ff"><b>This is a demo with sample data.</b> Try accepting a job, sending a timesheet or booking time off. Nothing is saved or sent, and refreshing the page starts again. <a href="/interpreters#apply">Apply to join ClickBSL</a></div>';
const VIEW_REAL = VIEW;
VIEW = D => demoNote + VIEW_REAL(D);
ACT = async (act, t) => {
  const D = DEMO, val = id => root.querySelector(id)?.value?.trim() || '';
  if (act === 'demo-reset') { DEMO = null; S.ui = {}; await load(); return flash('Demo reset.'); }
  if (act === 'online') {
    D.subj.on_demand_online = !D.subj.on_demand_online;
    D.live.queue = D.subj.on_demand_online ? [{ id: 'dc1', mode: 'meet', client_name: 'Client J', queued_at: new Date(Date.now() - 20000).toISOString() }] : [];
    draw(); return flash(D.subj.on_demand_online ? 'You\'re online. A demo caller is waiting in Live calls.' : 'You\'re offline.');
  }
  if (act === 'call-take') { D.live.queue = []; draw(); return flash('In the real dashboard the video call opens on this page now.'); }
  if (act === 'offer') {
    const o = D.offers.find(x => x.id === t.dataset.id); if (!o) return;
    D.offers = D.offers.filter(x => x !== o);
    if (t.dataset.yes === '1') { D.jobs.push(Object.assign(o.booking, { status: 'confirmed', interpreter_id: D.subj.id, deaf_person_name: 'Client H' })); D.jobs.sort((a, b) => startOf(a) - startOf(b)); draw(); return flash('Job accepted. It\'s in your schedule.'); }
    draw(); return flash('Offer declined.');
  }
  if (act === 'ts-addexp') { S.ui.exp = S.ui.exp || {}; S.ui.exp[t.dataset.id] = (S.ui.exp[t.dataset.id] || 0) + 1; return draw(); }
  if (act === 'ts-send') {
    const id = t.dataset.id, b = D.jobs.find(x => x.id === id), v = k => val('#ts-' + k + '-' + id);
    if (!v('st') || !v('en')) return flash('Add your start and finish times.', true);
    const mins = Math.max(0, (new Date('2000-01-01T' + v('en')) - new Date('2000-01-01T' + v('st'))) / 6e4 - Number(v('br') || 0));
    const expenses = Array.from({ length: (S.ui.exp || {})[id] || 0 }, (_, i) => ({ kind: v('ek-' + i), amount: Number(v('ea-' + i)) })).filter(e => e.amount);
    D.sheets.unshift({ id: 't' + Date.now(), booking_id: id, status: 'submitted', start_time: v('st'), end_time: v('en'), worked_minutes: mins, break_minutes: Number(v('br') || 0), miles: Number(v('mi') || 0), expenses,
      quote: { payout: Math.round(35 * Math.max(60, mins) / 60 * 100) / 100 }, booking: { reference: b.reference, start_date: b.start_date, deaf_person_name: b.deaf_person_name } });
    if (S.ui.exp) delete S.ui.exp[id];
    draw(); return flash('Timesheet sent to the bookings team.');
  }
  if (act === 'add-off') {
    const f = val('#av-from'), to = val('#av-to') || f;
    if (!f) return flash('Pick a start date.', true);
    if (to < f) return flash('End date is before start date.', true);
    D.avail.push({ id: 'a' + Date.now(), kind: 'unavailable', starts_at: new Date(f + 'T00:00:00').toISOString(), ends_at: addDays(new Date(to + 'T00:00:00'), 1).toISOString(), note: val('#av-note') || null });
    return draw();
  }
  if (act === 'del-off') { D.avail = D.avail.filter(a => a.id !== t.dataset.id); return draw(); }
  if (act === 'doc-send') {
    const kind = val('#dc-kind'), expiry = val('#dc-exp');
    if (!expiry) return flash('Add the new expiry date.', true);
    if (expiry < new Date().toISOString().slice(0, 10)) return flash('That expiry date has already passed.', true);
    D.docs.unshift({ id: 'd' + Date.now(), kind, expiry, status: 'pending', submitted_at: new Date().toISOString() });
    draw(); return flash('Sent. In the real dashboard the team checks it and updates your record.');
  }
  if (act === 'bank-edit') { S.ui.bankEdit = !S.ui.bankEdit; return draw(); }
  if (act === 'bank-save') return flash('Bank details can\'t be changed in the demo.', true);
  if (act === 'sb-accept') { D.subj.self_bill_agreed_at = new Date().toISOString(); draw(); return flash('Thank you. Self-billing is set up.'); }
  if (act === 'st-view') { const s = D.stmts.find(x => x.id === t.dataset.id); if (s) printDoc(s.statement_no, statementDoc(D, s)); return; }
  if (act === 'work-save') { const v = workValues(); if (!v) return; Object.assign(D.subj, v); draw(); return flash('Saved. In the real dashboard, this decides which jobs you match.'); }
  if (act === 'pref-save') { const v = prefValues(); if (!v) return; Object.assign(D.subj, v); draw(); return flash('Saved. We\'ll send your booking updates by ' + PREF_LABEL[v.contact_preference] + '.'); }
};
boot = async () => { S.user = { id: DEMO_ME.id, email: DEMO_ME.email }; S.me = DEMO_ME; S.blocked = false; S.mfa = S.pw = null; await load(); };
