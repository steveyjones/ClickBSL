// ===== Interpreter / CSW portal (LSP) =====
async function LOAD() {
  const V = await subjectFor(['interpreter']);
  if (!V.subject) return { V, offers: [], jobs: [], avail: [], subj: null };
  const me = V.subject.id;
  const [offers, jobs, avail, meRow, sheets, docs, stmts] = await Promise.all([
    sb.rpc('my_offers', { p_person: me }).then(r => r.data || [], () => []), // offer details without the client's contact details
    q(sb.from('my_bookings').select('*').or(`interpreter_id.eq.${me},coworker_id.eq.${me}`).neq('status', 'cancelled').order('starts_at')),
    q(sb.from('availability').select('*').eq('interpreter_id', me).gte('ends_at', new Date().toISOString()).order('starts_at')),
    q(sb.from('people').select('*').eq('id', me).single()),
    q(sb.from('timesheets').select('id,booking_id,interpreter_id,start_time,end_time,break_minutes,worked_minutes,miles,travel_minutes,notes,status,client_confirmed_at,client_note,submitted_at,decided_at,decided_by,reject_reason, expenses:timesheet_expenses(*), booking:my_bookings(reference,start_date,start_time,service,client_name,deaf_person_name)').eq('interpreter_id', me).order('submitted_at', { ascending: false }).limit(50)),
    q(sb.from('compliance_documents').select('id,kind,number,expiry,status,note,submitted_at,decided_at').eq('person_id', me).order('submitted_at', { ascending: false }).limit(50)),
    q(sb.from('pay_statements').select('*').eq('interpreter_id', me).in('status', ['issued', 'paid']).order('issued_at', { ascending: false }).limit(24)),
  ]);
  if (sheets.length) {
    const own = await q(sb.from('my_timesheet_pay').select('timesheet_id,payout').in('timesheet_id', sheets.map(t => t.id)));
    sheets.forEach(t => { const p = own.find(o => o.timesheet_id === t.id); t.quote = p ? { payout: p.payout } : null; });
  }
  const { data: pay } = await sb.rpc('my_offer_pay');
  const offerPay = Object.fromEntries((pay || []).map(r => [r.offer_id, r]));
  // bank details are only ever shown to the person themselves, masked (staff viewing as someone see nothing)
  const bank = V.viewAs ? null : ((await sb.rpc('my_bank_details')).data || {});
  const live = await liveCalls(meRow);
  if (!V.viewAs) liveWatch();
  return { V, subj: meRow, offers: offers.filter(o => o.booking), offerPay, jobs, avail, sheets, docs, stmts, bank, live };
}


// ---- Live on-demand calls (same queue as the app's Live tab) ----
const CALL_MODE = { call: 'Call', meet: 'Meet', read_write: 'Read & write', tech: 'Tech' };
async function liveCalls(me) {
  if (!me) return { queue: [], active: null };
  const can = PROFS(me);
  const [q, a] = await Promise.all([
    sb.from('calls').select('id,mode,support_type,client_name,queued_at,note,dial_label').eq('status', 'waiting').order('queued_at'),
    sb.from('calls').select('id,mode,client_name,started_at,dial_number,dial_label,dial_status,dial_error,dial_test,dial_answered_at').eq('status', 'active').eq('interpreter_id', me.id).limit(1),
  ]);
  return { queue: (q.data || []).filter(c => can.includes(c.support_type || 'interpreter')), active: (a.data || [])[0] || null };
}
// VRS = a Call (the client's "ring a phone number" service). The number may come later, signed on video.
const isVrs = c => !!(c && (c.mode === 'call' || c.dial_number));
const dialWho = c => c.dial_number ? (c.dial_label ? c.dial_label + ', ' : '') + prettyNumber(c.dial_number) : (c.dial_label ? c.dial_label + ' (ask the client for the number)' : 'the number the client gives you');
// While a call waits, only who they're ringing is shown; the number appears once an interpreter takes it.
const queueWho = c => c.dial_label || 'a phone number';
const VRS_PILL = '<span style="display:inline-block;background:#E6007E;color:#fff;font-weight:800;font-size:12px;letter-spacing:.04em;border-radius:999px;padding:3px 10px;vertical-align:middle">VRS PHONE CALL</span>';
const ago = iso => { const s = Math.max(0, Math.round((Date.now() - new Date(iso)) / 1000)); return s < 60 ? s + 's' : Math.floor(s / 60) + 'm ' + (s % 60) + 's'; };
function liveCard(D) {
  const me = D.subj, L = D.live || { queue: [], active: null };
  if (!me.on_demand_online && !L.active) return `<div class="card" id="lsp-live" style="margin-bottom:16px"><h2>Live calls</h2><p class="muted small" style="margin:0">Switch <b>On-demand</b> to Online (top right) to see Deaf people waiting for an interpreter and take calls here, with video in your browser. Keep this page open while you're online: you'll hear a chime when someone is waiting.</p></div>`;
  return `<div class="card" id="lsp-live" style="margin-bottom:16px;border:2px solid ${L.queue.length ? '#E6007E' : '#e2e8f2'}"><h2>Live calls</h2>
    ${L.active ? `<div class="msg" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap"><b style="flex:1">${isVrs(L.active) ? `${VRS_PILL} You're on a phone call for ${esc(L.active.client_name || 'a client')}${' to ' + esc(dialWho(L.active))}` : `You're on a call with ${esc(L.active.client_name || 'a client')} (${esc(CALL_MODE[L.active.mode] || L.active.mode)})`}</b><button class="sm" data-act="call-open" data-id="${L.active.id}">Return to call</button></div>` : ''}
    ${L.queue.length ? `<table>${L.queue.map(c => isVrs(c) ? `<tr style="background:#fff0f7"><td style="border-left:4px solid #E6007E"><div>${VRS_PILL} <b>Phone call</b></div><div style="font-weight:700;margin-top:4px">📞 Ring ${esc(queueWho(c))}</div><div class="muted small">For ${esc(c.client_name || 'a client')}. You'll see the number once you take the call. You ring it from ClickBSL and speak to them by voice, while you sign to the client on video.${c.note ? ' · ' + esc(c.note) : ''}</div></td><td><span class="b a">Waiting ${ago(c.queued_at)}</span></td>
      <td style="text-align:right"><button data-act="call-take" data-id="${c.id}" ${L.active ? 'disabled' : ''}>Take VRS call</button></td></tr>`
      : `<tr><td><b>${esc(CALL_MODE[c.mode] || c.mode)}</b> <span class="muted small">(video only)</span><div class="muted small">${esc(c.client_name || 'A client')}${c.note ? ' · ' + esc(c.note) : ''}</div></td><td><span class="b a">Waiting ${ago(c.queued_at)}</span></td>
      <td style="text-align:right"><button data-act="call-take" data-id="${c.id}" ${L.active ? 'disabled' : ''}>Take this call</button></td></tr>`).join('')}</table>
      <p class="muted small">The first interpreter to take a call gets it. The video opens on this page.</p>`
      : `<div class="empty small">Nobody waiting right now. Keep this page open: you'll hear a chime when someone needs an interpreter.</div>`}</div>`;
}
function lspChime() { try { const a = new (window.AudioContext || window.webkitAudioContext)(); [0, .18].forEach((t, i) => { const o = a.createOscillator(), g = a.createGain(); o.frequency.value = i ? 880 : 660; o.connect(g); g.connect(a.destination); g.gain.setValueAtTime(.15, a.currentTime + t); g.gain.exponentialRampToValueAtTime(.001, a.currentTime + t + .4); o.start(a.currentTime + t); o.stop(a.currentTime + t + .45); }); } catch (e) {} }
// Repaints only the Live calls card, so half-filled timesheets below are never lost.
async function liveRefresh() {
  if (!S.data || !S.data.subj || S.data.V.viewAs) return;
  const before = new Set(((S.data.live || {}).queue || []).map(c => c.id));
  S.data.live = await liveCalls(S.data.subj);
  const L = S.data.live, fresh = L.queue.filter(c => !before.has(c.id));
  if (fresh.length && S.data.subj.on_demand_online) lspChime();
  document.title = L.queue.length && S.data.subj.on_demand_online ? `(${L.queue.length}) waiting · ${TITLE}` : TITLE;
  if (S.call && S.call.side === 'interp' && (!L.active || L.active.id !== S.call.id)) { S.call = null; paintCall(); flash('The call has ended.'); }
  if (S.call && S.call.side === 'interp' && L.active) { S.call.phone = L.active; paintPhone(); }
  const el = root.querySelector('#lsp-live'); if (el) el.outerHTML = liveCard(S.data);
}
function liveWatch() {
  if (S.liveWatch) return;
  const ch = sb.channel('lsp-calls').on('postgres_changes', { event: '*', schema: 'public', table: 'calls' }, () => liveRefresh()).subscribe();
  S.liveWatch = { ch, t: setInterval(liveRefresh, 10000) };
}
async function openLiveCall(id) {
  const { data, error } = await sb.functions.invoke('video-room', { body: { call_id: id } });
  if (error || (data && data.error)) return flash("The video couldn't start: " + ((data && data.error) || error.message), true);
  const active = (S.data.live || {}).active;
  S.call = { id, side: 'interp', room: data && data.url ? data : null, title: active && active.id === id && isVrs(active) ? 'VRS phone call' : 'Live call', phone: active && active.id === id ? active : null };
  paintCall(); paintPhone();
}

// ---- Video relay: ring a phone and join it to the video call (calls with mode 'call') ----
const DIAL_TEXT = { dialing: 'Dialling…', ringing: 'Ringing…', answered: 'Connected', ended: 'Phone call ended', failed: "Didn't connect" };
function prettyNumber(n) {
  if (!n || !n.startsWith('+44')) return n || '';
  const d = '0' + n.slice(3);
  return d.startsWith('02') ? `${d.slice(0, 3)} ${d.slice(3, 7)} ${d.slice(7)}` : `${d.slice(0, 5)} ${d.slice(5)}`;
}
// A bar under the call header. Repainted on its own so the video iframe never reloads.
function paintPhone() {
  const box = document.getElementById('cbsl-call'), P = S.call && S.call.phone;
  let el = document.getElementById('cbsl-phone');
  if (!box || !P || P.mode !== 'call') { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('div'); el.id = 'cbsl-phone'; box.insertBefore(el, box.children[1] || null); }
  el.setAttribute('style', 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 16px;background:#0b2a5c;color:#fff;font-size:15px');
  const live = ['dialing', 'ringing', 'answered'].includes(P.dial_status);
  const who = P.dial_label || (P.dial_number ? prettyNumber(P.dial_number) : 'the phone');
  const secs = P.dial_status === 'answered' && P.dial_answered_at ? Math.max(0, Math.round((Date.now() - new Date(P.dial_answered_at)) / 1000)) : null;
  const status = P.dial_status ? (DIAL_TEXT[P.dial_status] || P.dial_status) + (secs !== null ? ` · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : '') : '';
  const btn = (label, bg) => `<button type="button" id="cbsl-phone-btn" style="font:inherit;font-weight:700;border:0;border-radius:10px;padding:9px 18px;background:${bg};color:#fff;cursor:pointer">${label}</button>`;
  if (live) {
    el.innerHTML = `${VRS_PILL}<b style="flex:1">📞 ${esc(who)}: ${esc(status)}${P.dial_test ? ' (test, no real call)' : ''}</b>${btn('Hang up', '#d43b3b')}`;
  } else {
    const typed = el.querySelector('#cbsl-phone-num');
    const val = typed ? typed.value : (P.dial_number ? prettyNumber(P.dial_number) : '');
    el.innerHTML = `${VRS_PILL}<b>📞 Ring${P.dial_label ? ' ' + esc(P.dial_label) : ''}:</b>
      <input id="cbsl-phone-num" type="tel" placeholder="Number to ring" value="${esc(val)}" style="font:inherit;font-weight:700;border:0;border-radius:10px;padding:8px 10px;min-width:180px;flex:1;max-width:260px">
      ${btn(P.dial_status ? 'Redial' : 'Dial', '#0a7a43')}
      ${P.dial_status ? `<span style="color:#ffd2d2;font-size:13px">${esc(status)}${P.dial_error ? ' · ' + esc(P.dial_error) : ''}</span>` : '<span style="color:#c9d6ea;font-size:13px;flex-basis:100%">This is a VRS phone call. Greet the client on video, then tap Dial. ClickBSL rings the number from 020 4538 7785 and the hearing person joins by voice. Introduce it as a relay call.</span>'}`;
  }
  el.querySelector('#cbsl-phone-btn').onclick = () => phoneAct(live ? 'stop' : 'start').catch(err => flash(err.message || String(err), true));
  clearTimeout(S.phoneTick); if (P.dial_status === 'answered') S.phoneTick = setTimeout(paintPhone, 1000);
}
async function phoneAct(action) {
  const b = document.getElementById('cbsl-phone-btn'); if (b) { b.disabled = true; b.textContent = '…'; }
  const n = document.getElementById('cbsl-phone-num');
  const { data, error } = await sb.functions.invoke('vrs-dial', { body: { action, call_id: S.call.id, number: action === 'start' && n ? n.value : undefined } });
  let msg = data && data.error;
  if (!msg && error) { try { msg = (await error.context.json()).error; } catch (e) { msg = error.message; } }
  if (msg) flash((action === 'start' ? "Couldn't ring: " : "Couldn't hang up: ") + msg, true);
  await liveRefresh();
}

const TS_BADGE = t => ({ submitted: '<span class="b a">Sent</span>', confirmed: '<span class="b bl">Client confirmed</span>', disputed: '<span class="b r">Client queried</span>', approved: '<span class="b g">Approved</span>', rejected: '<span class="b r">Sent back</span>' }[t.status] || esc(t.status));
const EXP_KINDS = [['parking', 'Parking'], ['train', 'Train'], ['bus', 'Bus'], ['taxi', 'Taxi'], ['toll', 'Toll'], ['other', 'Other']];
function tsForm(b, rejected) {
  const n = (S.ui.exp || {})[b.id] || 0;
  return `<div style="border:1px solid #e2e8f2;border-radius:12px;padding:14px;margin-bottom:12px">
    <div class="row" style="justify-content:space-between"><div><b>${when(b)}</b> · ${svc(b.service)}<div class="muted small">${esc(b.reference)} · ${esc(b.deaf_person_name || b.client_name || '')} · booked ${hrs(b.duration_minutes)}</div></div></div>
    ${rejected ? `<div class="msg small" style="background:#fde8e8">Sent back: ${esc(rejected.reject_reason || 'please check and resend')}</div>` : ''}
    <div class="grid" style="margin-top:10px;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px">
      <label class="small">Start<br><input id="ts-st-${b.id}" type="time" value="${esc(b.start_time || '')}"></label>
      <label class="small">Finish<br><input id="ts-en-${b.id}" type="time"></label>
      <label class="small">Break (min)<br><input id="ts-br-${b.id}" type="number" min="0" value="0"></label>
      ${b.service === 'onsite' ? `<label class="small">Miles driven<br><input id="ts-mi-${b.id}" type="number" min="0" step="0.1" value="0"></label>
      <label class="small">Travel time (min)<br><input id="ts-tr-${b.id}" type="number" min="0" value="0"></label>` : ''}
    </div>
    ${Array.from({ length: n }, (_, i) => `<div class="row" style="margin-top:8px"><select id="ts-ek-${b.id}-${i}">${EXP_KINDS.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>
      <input id="ts-ea-${b.id}-${i}" type="number" min="0" step="0.01" placeholder="£" style="width:90px"><input id="ts-ed-${b.id}-${i}" placeholder="What for" style="flex:1;min-width:120px">
      <label class="small">Receipt <input id="ts-ef-${b.id}-${i}" type="file" accept="image/*,application/pdf"></label></div>`).join('')}
    <div class="row" style="margin-top:8px"><button class="sm sec" data-act="ts-addexp" data-id="${b.id}">+ Add expense</button></div>
    <label class="small" style="display:block;margin-top:8px">Notes for the office<br><input id="ts-no-${b.id}" style="width:100%" placeholder="Anything we should know"></label>
    <div class="row" style="margin-top:10px"><button data-act="ts-send" data-id="${b.id}">Send timesheet</button><span class="muted small">Sending confirms you attended and the times are correct.</span></div></div>`;
}

const DOC_KINDS = [['nrcpd', 'NRCPD registration'], ['dbs', 'DBS certificate'], ['insurance', 'Insurance certificate'], ['rtw', 'Right to work (visa or permission)'], ['rsli', 'New NRCPD badge: I\'m now an RSLI']];
// a trainee (TSLI) who has qualified sends their new NRCPD badge; the team checks it and switches them to RSLI
const isTsli = p => p && PROFS(p).includes('interpreter') && p.interpreter_level === 'TSLI';
const DOC_ST = { pending: '<span class="b a">Being checked</span>', accepted: '<span class="b g">Accepted</span>', rejected: '<span class="b r">Sent back</span>' };
// an accepted document past its expiry date shows as expired, matching docRag
const docExpired = d => d.status === 'accepted' && d.expiry && daysTo(d.expiry) < 0;
// the date on record is still good, but every copy we hold has run out and no newer one is waiting to be checked
function docCopyNeeded(docs, kind, date) {
  const held = (docs || []).filter(d => (d.kind === kind || (kind === 'nrcpd' && d.kind === 'rsli')) && d.status !== 'rejected');
  return daysTo(date) >= 0 && held.length > 0 && held.every(docExpired);
}
function docUpload(D) {
  const list = (D.docs || []).slice(0, 10);
  const rsliWait = (D.docs || []).some(d => d.kind === 'rsli' && d.status === 'pending');
  return `${isTsli(D.subj) ? `<div style="margin:12px 0 0;padding:10px 12px;border-radius:12px;background:#eef4ff" class="small">${rsliWait ? '<b>Your RSLI badge is being checked.</b> You\'ll be offered all types of work once the team accepts it.' : '<b>Qualified as an RSLI?</b> Choose <b>New NRCPD badge: I\'m now an RSLI</b> below and upload your new badge. Once the team checks it, you can be offered all types of work.'}</div>` : ''}
    <h3 style="margin:16px 0 6px">Upload a renewed document</h3>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px">
      <label class="small">Document<br><select id="dc-kind">${DOC_KINDS.filter(([k]) => (k !== 'nrcpd' || !D.subj || PROFS(D.subj).includes('interpreter')) && (k !== 'rsli' || isTsli(D.subj))).map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
      <label class="small">Number <span class="muted">(optional)</span><br><input id="dc-num" placeholder="Registration or certificate no."></label>
      <label class="small">New expiry date<br><input id="dc-exp" type="date"></label>
      <label class="small">File (PDF or photo, max 10 MB)<br><input id="dc-file" type="file" accept="application/pdf,image/*"></label>
    </div>
    <div class="row" style="margin-top:8px"><button data-act="doc-send">Send for checking</button><span class="muted small">The team checks it, then your date updates here.</span></div>
    ${list.length ? `<table style="margin-top:10px">${list.map(d => `<tr><td>${esc((DOC_KINDS.find(k => k[0] === d.kind) || [, d.kind])[1])}<div class="muted small">sent ${new Date(d.submitted_at).toLocaleDateString('en-GB')}</div></td><td class="small">${docExpired(d) ? 'expired' : 'expires'} ${fdatey(d.expiry)}</td><td>${docExpired(d) ? '<span class="b r">Expired</span>' : DOC_ST[d.status] || ''}${d.status === 'rejected' && d.note ? `<div class="small muted">${esc(d.note)}</div>` : ''}</td></tr>`).join('')}</table>` : ''}`;
}

const money2 = v => '£' + Number(v || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function payCard(D) {
  const me = D.subj, st = D.stmts || [];
  return `<div class="card" style="margin-top:16px"><h2>Pay and self-billing</h2>
    ${me.self_bill_agreed_at ? `<p class="small muted">You agreed to self-billing on ${fdatey(me.self_bill_agreed_at.slice(0, 10))}. ClickBSL issues your invoices for you each month, so you don't need to send us one.</p>`
      : `<div style="padding:12px 14px;border-radius:12px;background:#fff7e6"><b>Self-billing agreement</b>
        <p class="small" style="margin:6px 0">ClickBSL pays you through self-billing. We create a numbered invoice for your approved sessions each month (shown below), and you don't send us your own invoice. By accepting, you agree that:</p>
        <ul class="small" style="margin:0 0 8px 18px;padding:0"><li>ClickBSL will raise self-billed invoices for the services you provide to us</li><li>you won't issue your own invoices for those sessions</li><li>you'll tell us straight away if you register for VAT, deregister, or your VAT number changes</li><li>you'll check each statement and tell us within 14 days if anything is wrong</li><li>this agreement lasts 12 months and renews unless either of us ends it</li></ul>
        <button data-act="sb-accept">I agree to self-billing</button></div>`}
    ${st.length ? `<table style="margin-top:10px"><tr><th>Statement</th><th>Sessions</th><th>Total</th><th>Status</th><th></th></tr>${st.map(s => `<tr><td><b>${esc(s.statement_no)}</b><div class="muted small">${fdatey((s.issued_at || '').slice(0, 10))}</div></td><td>${(s.lines || []).length}</td><td>${money2(s.total)}</td><td>${s.status === 'paid' ? '<span class="b g">Paid</span>' : '<span class="b bl">Being paid</span>'}</td><td style="text-align:right"><button class="sm ghost" data-act="st-view" data-id="${s.id}">View</button></td></tr>`).join('')}</table>` : '<div class="empty small">No statements yet. They appear here once a pay run is approved.</div>'}</div>`;
}
// Bank details for pay: saved through set_my_bank_details, which emails the person and finance on every change
function bankCard(D) {
  if (!D.bank) return `<div class="card" style="margin-top:16px"><h2>Bank details</h2><div class="empty small">Bank details are private. They're only shown to the person themselves.</div></div>`;
  const b = D.bank, has = !!b.account, edit = S.ui.bankEdit || !has;
  return `<div class="card" style="margin-top:16px"><h2>Bank details for your pay</h2>
    ${has ? `<table><tr><td class="muted small">Name on account</td><td><b>${esc(b.account_name)}</b></td></tr><tr><td class="muted small">Sort code</td><td><b>${esc(b.sort)}</b></td></tr><tr><td class="muted small">Account number</td><td><b>${esc(b.account)}</b></td></tr></table>
      <p class="muted small">Last changed ${new Date(b.updated_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}${b.by_finance ? ' by the finance team' : ''}. For your security we only show the last few numbers.</p>`
      : `<p class="small" style="margin-top:0">Add the UK bank account you'd like your pay to go into.</p>`}
    ${edit ? `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-top:8px">
        <label class="small">Name on the account<br><input id="bk-name" autocomplete="off" placeholder="As the bank has it"></label>
        <label class="small">Sort code<br><input id="bk-sort" inputmode="numeric" autocomplete="off" placeholder="12-34-56" maxlength="8"></label>
        <label class="small">Account number<br><input id="bk-acc" inputmode="numeric" autocomplete="off" placeholder="8 numbers" maxlength="8"></label></div>
      <div class="row" style="margin-top:8px"><button data-act="bank-save">${has ? 'Save new details' : 'Save bank details'}</button>${has ? '<button class="sec" data-act="bank-edit">Cancel</button>' : ''}</div>
      <p class="muted small">We email you and the finance team whenever these change, so you'll know if anyone else changes them.</p>`
      : `<div class="row"><button class="sm sec" data-act="bank-edit">Change bank details</button></div>`}</div>`;
}
function statementDoc(D, s) {
  const me = D.subj;
  return `<h1>Self-billed invoice ${esc(s.statement_no)}</h1><div class="muted">Issued ${fdatey((s.issued_at || '').slice(0, 10))}</div>
    <div class="box"><div><b>Supplier</b><br>${esc([me.first_name, me.last_name].filter(Boolean).join(' '))}<br>${esc(me.email || '')}${s.vat_number ? '<br>VAT no. ' + esc(s.vat_number) : ''}</div><div><b>Customer</b><br>ClickBSL<br>clickbsl.com</div></div>
    <table><tr><th>Date</th><th>Reference</th><th>Service</th><th>Time</th><th>Billed</th><th>Miles</th><th class="r">Amount</th></tr>
    ${(s.lines || []).map(l => `<tr><td>${fdatey(l.date)}</td><td>${esc(l.reference || '')}</td><td>${esc(svc(l.service))}</td><td>${l.start_time ? esc(l.start_time) + '–' + esc(l.end_time || '') : ''}</td><td>${hmin(l.minutes)}</td><td>${l.miles ? esc(l.miles) : ''}</td><td class="r">${money2(l.amount)}</td></tr>`).join('')}
    <tr class="tot"><td colspan="6">Net</td><td class="r">${money2(s.subtotal)}</td></tr>${Number(s.vat) ? `<tr class="tot"><td colspan="6">VAT</td><td class="r">${money2(s.vat)}</td></tr>` : ''}<tr class="tot"><td colspan="6">Total</td><td class="r">${money2(s.total)}</td></tr></table>
    <div class="note">Issued by ClickBSL on your behalf under our self-billing agreement. Please don't issue your own invoice for these sessions.${s.vat_number ? ' The VAT shown is your output tax due to HMRC.' : ''}</div>`;
}

// How they'd like to work (people.services): the same question as the application form. It decides which jobs
// they match on the Bookings dashboard. Shown near the top until it's answered, then lower down to change later.
// Gender is optional: it's only used when a client asks for a female or male interpreter, and blank means not given.
const WORK_WAYS = [['onsite', 'In person', 'You travel to the job'], ['remote', 'Remote', 'Booked jobs by video'], ['on_demand', 'Instant video calls', 'Calls you take when you switch On-demand to Online']];
function workCard(me) {
  const cur = me.services || [], ask = !cur.length;
  return `<div class="card" id="lsp-work" style="margin:16px 0${ask ? ';border:2px solid #E6007E' : ''}"><h2>How you would like to work</h2>
    <fieldset style="border:0;margin:0;padding:0;min-width:0"><legend class="small" style="padding:0;margin:0 0 6px">${ask ? '<b>Please answer this so we can offer you the right jobs.</b> ' : ''}Tick all that suit you.</legend>
      ${WORK_WAYS.map(([v, l, h]) => `<label style="display:flex;gap:10px;align-items:center;padding:7px 0;cursor:pointer"><input type="checkbox" class="ww" value="${v}" ${cur.includes(v) ? 'checked' : ''}> <span><b>${l}</b> <span class="muted small">${h}</span></span></label>`).join('')}</fieldset>
    <fieldset style="border:0;margin:14px 0 0;padding:0;min-width:0"><legend style="padding:0;margin:0 0 4px"><b>Your gender</b> <span class="muted small">(optional)</span></legend>
      <div class="muted small" style="margin-bottom:4px">Some clients ask for a female or male interpreter. We only use this to match those requests.</div>
      ${[['female', 'Female'], ['male', 'Male'], ['', 'Prefer not to say']].map(([v, l]) => `<label style="display:inline-flex;gap:8px;align-items:center;padding:7px 18px 7px 0;cursor:pointer"><input type="radio" name="wg" value="${v}" ${(me.gender || (ask ? null : '')) === v ? 'checked' : ''}> ${l}</label>`).join('')}</fieldset>
    <div class="row" style="margin-top:10px"><button data-act="work-save">Save</button><span class="muted small">You can change this at any time. It doesn't affect jobs you've already accepted.</span></div></div>`;
}
// What's ticked, or null (with a message) if nothing is
function workValues() {
  const services = [...root.querySelectorAll('.ww:checked')].map(x => x.value);
  if (!services.length) { flash('Tick at least one way you would like to work.', true); return null; }
  return { services, gender: root.querySelector('input[name="wg"]:checked')?.value || null };
}

function VIEW(D) {
  if (!D.subj) return viewAsBar(D.V, 'interpreter') + '<div class="card"><div class="empty">No interpreters on file yet.</div></div>';
  const me = D.subj, now = new Date(), t0 = today();
  const upcoming = D.jobs.filter(b => endOf(b) && endOf(b) >= now);
  const week = upcoming.filter(b => startOf(b) < addDays(t0, 8));
  const mStart = new Date(t0.getFullYear(), t0.getMonth(), 1), mEnd = new Date(t0.getFullYear(), t0.getMonth() + 1, 1);
  const monthMins = D.jobs.filter(b => startOf(b) && startOf(b) >= mStart && startOf(b) < mEnd).reduce((s, b) => s + (b.actual_minutes || b.duration_minutes || 0), 0);
  const sent = new Set((D.sheets || []).filter(t => t.status !== 'rejected').map(t => t.booking_id));
  // pay for this month's jobs: approved timesheets, plus ones sent and waiting for approval
  const mKey = `${t0.getFullYear()}-${String(t0.getMonth() + 1).padStart(2, '0')}`;
  const inMonth = (D.sheets || []).filter(t => t.quote && (t.booking?.start_date || '').slice(0, 7) === mKey && !['rejected'].includes(t.status));
  const earned = inMonth.filter(t => t.status === 'approved').reduce((s, t) => s + Number(t.quote.payout || 0), 0);
  const waiting = inMonth.filter(t => t.status !== 'approved').reduce((s, t) => s + Number(t.quote.payout || 0), 0);
  const toSheet = D.jobs.filter(b => endOf(b) && endOf(b) < now && ['confirmed', 'in_progress', 'timesheet_in'].includes(b.status) && !sent.has(b.id));
  const docs = [...(PROFS(me).includes('interpreter') ? [['NRCPD registration', me.nrcpd_expiry, 'nrcpd', 'card']] : []), ['DBS check', me.dbs_expiry, 'dbs', 'certificate'], ['Insurance', me.insurance_expiry, 'insurance', 'certificate'], ...(me.rtw_expiry ? [['Right to work', me.rtw_expiry, 'rtw', 'document']] : [])]
    .map(([k, date, kind, word]) => [k, date, date && docCopyNeeded(D.docs, kind, date) ? `New ${word} needed` : '']);
  const docBad = docs.filter(([, d, need]) => need || docRag(d)[0] !== 'g').length;

  return viewAsBar(D.V, 'interpreter') + `<div class="row" style="justify-content:space-between"><div><h1>Hi ${esc(me.first_name || '')}</h1><div class="muted">${now.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })} · ${profLabel(me)}${PROFS(me).includes('csw') && me.csw_level ? ' (' + esc(me.csw_level) + ')' : ''}</div></div>
    <div class="toggle">On-demand: ${me.on_demand_online ? 'Online' : 'Offline'} <button class="sw ${me.on_demand_online ? 'on' : ''}" data-act="online" aria-label="Toggle on-demand availability"></button></div></div>
  <div class="tiles">
    ${tile('Job offers', D.offers.length, 'waiting for your answer', D.offers.length ? 'a' : '')}
    ${tile('Next 7 days', week.length, hrs(week.reduce((s, b) => s + (b.duration_minutes || 0), 0)) + ' booked')}
    ${tile('This month', gbp(earned.toFixed(2)), (waiting ? gbp(waiting.toFixed(2)) + ' waiting for approval · ' : 'approved timesheets · ') + hrs(monthMins) + ' booked or worked')}
    ${tile('Timesheets due', toSheet.length, 'jobs to sign off', toSheet.length ? 'a' : 'g')}
    ${tile('Documents', docBad ? docBad : 'All valid', docBad ? 'to update' : '', docBad ? 'r' : 'g')}
  </div>
  ${(me.services || []).length ? '' : workCard(me)}
  ${D.V.viewAs ? '' : liveCard(D)}
  <div class="card"><h2>Job offers</h2>${D.offers.length ? `<div class="tscroll wide"><table><tr><th>When</th><th>Job</th><th>Where</th><th>Pay</th><th></th></tr>
    ${D.offers.map(o => { const b = o.booking, P = (D.offerPay || {})[o.id]; return `<tr><td><b>${when(b)}</b><div class="muted small">${hrs(b.duration_minutes)}</div></td><td>${svc(b.service)} · ${esc(aboutLine(b))}<div class="muted small">${who(b)}${b.interpreters_needed > 1 ? ' · co-worked' : ''} · ${esc(b.reference)}</div></td><td>${where(b)}</td>
      <td>${P ? `<b>${gbp(P.pay)}</b><div class="muted small">${hmin(P.billable_minutes)} at ${gbp(P.pay_rate)}/hr${b.service === 'onsite' && Number(P.mileage_rate) ? ` + ${Math.round(P.mileage_rate * 100)}p a mile` : ''}</div>` : '–'}</td>
      <td style="white-space:nowrap;text-align:right">${P && P.blocked ? `<span class="b r">${esc(P.blocked)}</span><div class="muted small">Upload your renewed document below to accept.</div>` : `<button class="sm" data-act="offer" data-id="${o.id}" data-yes="1">Accept</button>`} <button class="sm sec" data-act="offer" data-id="${o.id}" data-yes="0">Decline</button></td></tr>`; }).join('')}</table></div>
    <p class="muted small">First to accept gets the job. Pay is for the booked time (minimums and rounding included); mileage, travel and expenses go on your timesheet.</p>` : '<div class="empty">No offers right now.</div>'}</div>
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>My schedule</h2>${upcoming.length ? `<table><tr><th>When</th><th>Client</th><th>Where</th><th></th></tr>
      ${upcoming.map(b => `<tr><td><b>${when(b)}</b><div class="muted small">${hrs(b.duration_minutes)}</div></td><td>${esc(b.deaf_person_name || b.client_name || '')}<div class="muted small">${esc(b.organisation || '')}</div></td>
      <td>${where(b)}${b.service === 'onsite' && b.address ? `<div class="muted small">${esc(b.address)}${b.ask_for ? ' · ask for ' + esc(b.ask_for) : ''}</div>` : ''}${b.meeting_link ? `<div><a href="${esc(b.meeting_link)}" target="_blank" rel="noopener">Join link</a></div>` : ''}</td>
      <td>${b.coworker_id && b.interpreter_id === me.id && b.coworker_name ? '<div class="small muted">with ' + esc(b.coworker_name) + '</div>' : ''}${badge(b.status)}</td></tr>`).join('')}</table>` : '<div class="empty">Nothing booked yet.</div>'}</div>
    <div class="card"><h2>Timesheets due</h2>${toSheet.length ? toSheet.map(b => tsForm(b, (D.sheets || []).find(t => t.booking_id === b.id && t.status === 'rejected'))).join('') : '<div class="empty">No timesheets due.</div>'}</div>
  </div>
  ${(D.sheets || []).length ? `<div class="card" style="margin-top:16px"><h2>Timesheets sent</h2><table><tr><th>Job</th><th>Time</th><th>Mileage &amp; expenses</th><th>Pay</th><th>Status</th></tr>
    ${D.sheets.map(t => `<tr><td><b>${fdatey(t.booking?.start_date)}</b><div class="muted small">${esc(t.booking?.reference || '')} · ${esc(t.booking?.deaf_person_name || t.booking?.client_name || '')}</div></td>
      <td>${t.start_time ? esc(t.start_time) + '–' + esc(t.end_time) : ''}<div class="muted small">${hmin(t.worked_minutes)} worked${t.break_minutes ? ' · ' + t.break_minutes + ' min break' : ''}</div></td>
      <td class="small">${t.miles ? t.miles + ' miles' : ''}${(t.expenses || []).length ? '<div>' + t.expenses.map(e => esc(label(e.kind)) + ' ' + gbp(e.amount)).join(', ') + '</div>' : ''}</td>
      <td>${t.quote ? gbp(t.quote.payout) : '–'}</td>
      <td>${TS_BADGE(t)}${t.status === 'rejected' && t.reject_reason ? '<div class="small muted">' + esc(t.reject_reason) + '</div>' : ''}</td></tr>`).join('')}</table>
    <p class="muted small">Pay is an estimate from the current rate card until the bookings team approves it.</p></div>` : ''}
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>Documents</h2>${PROFS(me).some(x => x !== 'interpreter') ? `<p class="small" style="margin:0 0 8px"><b>Works as:</b> ${profLabel(me)}${(me.csw_skills || []).length ? ' · CSW skills: ' + me.csw_skills.map(cswSkill).map(esc).join(', ') : ''}<br><span class="muted">To change these, ask the bookings team.</span></p>` : ''}<table>${docs.map(([k, d, need]) => { const [r, txt] = docRag(d); return `<tr><td><b>${k}</b></td><td><span class="b ${r}">${esc(txt)}</span>${need ? ` <span class="b a">${need}</span>` : ''}</td></tr>`; }).join('')}</table>
      ${docUpload(D)}</div>
    <div class="card"><h2>Time off</h2>
      <div class="row" style="margin-bottom:10px"><label class="small">From <input id="av-from" type="date"></label><label class="small">To <input id="av-to" type="date"></label><input id="av-note" placeholder="Note (optional)" style="flex:1;min-width:120px"><button data-act="add-off">Add</button></div>
      ${D.avail.length ? `<table>${D.avail.map(a => `<tr><td>${new Date(a.starts_at).toLocaleDateString('en-GB')} – ${new Date(new Date(a.ends_at) - 1).toLocaleDateString('en-GB')}</td><td>${a.kind === 'unavailable' ? '<span class="b r">Unavailable</span>' : '<span class="b g">Available</span>'}</td><td class="small muted">${esc(a.note || '')}</td><td><button class="sm sec" data-act="del-off" data-id="${a.id}">Remove</button></td></tr>`).join('')}</table>` : '<div class="empty">No time off booked.</div>'}</div>
  </div>${payCard(D)}${bankCard(D)}${(me.services || []).length ? workCard(me) : ''}${contactPrefCard(D.subj)}`;
}

async function ACT(act, t) {
  if (act === 'pref-save') return savePref();
  if (act === 'work-save') {
    const v = workValues(); if (!v) return;
    t.disabled = true;
    const { data, error } = await sb.from('people').update(v).eq('id', S.data.subj.id).select('id');
    if (error || !(data || []).length) { t.disabled = false; return flash(error ? error.message : "Sorry, that didn't save. Please refresh the page and try again.", true); }
    await load(); return flash('Saved. We\'ll use this when we look for the right person for a job.');
  }
  if (act === 'online') { const on = !S.data.subj.on_demand_online; await q(sb.from('people').update({ on_demand_online: on }).eq('id', S.data.subj.id)); if (on) lspChime(); /* also unlocks sound for later alerts */ await load(); return liveRefresh(); }
  if (act === 'call-take') {
    t.disabled = true;
    const { error } = await sb.rpc('accept_call', { p_call: t.dataset.id });
    if (error) { await liveRefresh(); return flash(/taken|not waiting|no longer/i.test(error.message) ? 'Sorry, another interpreter took that call.' : error.message, true); }
    await liveRefresh(); return openLiveCall(t.dataset.id);
  }
  if (act === 'call-open') return openLiveCall(t.dataset.id);
  if (act === 'offer') {
    const yes = t.dataset.yes === '1';
    const { data, error } = await sb.rpc('respond_offer', { p_offer: t.dataset.id, p_accept: yes });
    if (error) { await load(); return flash(/filled|no longer/i.test(error.message) && !/expires/i.test(error.message) ? 'Sorry, that job has already been taken.' : error.message, true); }
    await load(); return flash(yes ? 'Job accepted. It\'s in your schedule.' : 'Offer declined.');
  }
  if (act === 'ts-addexp') { S.ui.exp = S.ui.exp || {}; S.ui.exp[t.dataset.id] = (S.ui.exp[t.dataset.id] || 0) + 1; return draw(); }
  if (act === 'ts-send') {
    const id = t.dataset.id, v = k => root.querySelector('#ts-' + k + '-' + id)?.value?.trim() || '';
    if (!v('st') || !v('en')) return flash('Add your start and finish times.', true);
    t.disabled = true;
    try {
      const expenses = [];
      for (let i = 0; i < ((S.ui.exp || {})[id] || 0); i++) {
        const amount = Number(v('ea-' + i)); if (!amount) continue;
        let receipt_path = null; const f = root.querySelector('#ts-ef-' + id + '-' + i)?.files?.[0];
        if (f) {
          if (f.size > 10 * 1024 * 1024) throw new Error('Receipts must be under 10 MB.');
          receipt_path = `${S.user.id}/${crypto.randomUUID()}-${f.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
          const { error: ue } = await sb.storage.from('receipts').upload(receipt_path, f);
          if (ue) throw ue;
        }
        expenses.push({ kind: v('ek-' + i), amount, description: v('ed-' + i), receipt_path });
      }
      const { error } = await sb.rpc('submit_timesheet_v2', { p: { booking_id: id, start_time: v('st'), end_time: v('en'), break_minutes: v('br') || 0, miles: v('mi') || 0, travel_minutes: v('tr') || 0, notes: v('no'), expenses } });
      if (error) throw error;
      if (S.ui.exp) delete S.ui.exp[id];
      await load(); return flash('Timesheet sent to the bookings team.');
    } catch (e) { t.disabled = false; return flash(e.message || String(e), true); }
  }
  if (act === 'add-off') {
    const f = root.querySelector('#av-from').value, to = root.querySelector('#av-to').value || f;
    if (!f) return flash('Pick a start date.', true);
    if (to < f) return flash('End date is before start date.', true);
    await q(sb.from('availability').insert({ interpreter_id: S.data.subj.id, kind: 'unavailable', starts_at: new Date(f + 'T00:00:00').toISOString(), ends_at: addDays(new Date(to + 'T00:00:00'), 1).toISOString(), note: root.querySelector('#av-note').value || null }));
    return load();
  }
  if (act === 'doc-send') {
    const kind = root.querySelector('#dc-kind').value, expiry = root.querySelector('#dc-exp').value, number = root.querySelector('#dc-num').value.trim(), f = root.querySelector('#dc-file').files?.[0];
    if (!expiry) return flash('Add the new expiry date.', true);
    if (expiry < new Date().toISOString().slice(0, 10)) return flash('That expiry date has already passed.', true);
    if (!f) return flash('Choose the file to upload.', true);
    if (f.size > 10 * 1024 * 1024) return flash('Files must be under 10 MB.', true);
    t.disabled = true;
    try {
      const path = `${S.user.id}/${(crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2))}-${f.name.replace(/[^A-Za-z0-9._-]/g, '_')}`;
      const { error: ue } = await sb.storage.from('compliance').upload(path, f);
      if (ue) throw ue;
      const { error } = await sb.rpc('submit_compliance_document', { p: { kind, expiry, number, file_path: path, file_name: f.name } });
      if (error) throw error;
      await load(); return flash('Sent. The team will check it and update your record.');
    } catch (e) { t.disabled = false; return flash(e.message || String(e), true); }
  }
  if (act === 'bank-edit') { S.ui.bankEdit = !S.ui.bankEdit; return draw(); }
  if (act === 'bank-save') {
    const v = k => root.querySelector('#bk-' + k)?.value?.trim() || '';
    const sort = v('sort').replace(/\D/g, ''), acc = v('acc').replace(/\D/g, '');
    if (v('name').length < 2) return flash('Add the name on the account.', true);
    if (sort.length !== 6) return flash('The sort code should be 6 numbers, like 12-34-56.', true);
    if (acc.length !== 8) return flash('The account number should be 8 numbers.', true);
    if (!confirm(`Pay into ${v('name')}, sort code ${sort.replace(/(..)(..)(..)/, '$1-$2-$3')}, account ${acc}?\n\nPlease check these carefully. We'll email you and the finance team to confirm the change.`)) return;
    t.disabled = true;
    const { data, error } = await sb.rpc('set_my_bank_details', { p_account_name: v('name'), p_sort_code: sort, p_account_number: acc });
    if (error) { t.disabled = false; return flash(error.message, true); }
    S.ui.bankEdit = false; await load();
    return flash(data && data.changed === false ? 'Those are already your bank details.' : 'Bank details saved. We\'ve emailed you a confirmation.');
  }
  if (act === 'sb-accept') {
    if (!confirm('Agree to self-billing? ClickBSL will issue your invoices for you and you won\'t send your own.')) return;
    const { error } = await sb.rpc('accept_self_billing');
    if (error) return flash(error.message, true);
    await load(); return flash('Thank you. Self-billing is set up.');
  }
  if (act === 'st-view') {
    const s = (S.data.stmts || []).find(x => x.id === t.dataset.id); if (!s) return;
    const w = window.open('', '_blank'); if (!w) return flash('Allow pop-ups for this page to view the statement.', true);
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(s.statement_no)}</title><style>body{font-family:Montserrat,Arial,sans-serif;color:#04193f;margin:32px;font-size:13px}h1{font-size:22px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin-top:8px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #e2e8f2}th{font-size:11px;text-transform:uppercase;color:#5b6b85}.r{text-align:right}.muted{color:#5b6b85}.box{display:flex;justify-content:space-between;margin:14px 0}.tot td{font-weight:700}.note{margin-top:22px;padding:10px 12px;background:#f3f6fb;border-radius:8px}@media print{button{display:none}}</style></head><body><button onclick="print()" style="float:right;padding:8px 14px">Print / save as PDF</button><img src="${LOGO}" alt="ClickBSL" style="height:42px">${statementDoc(S.data, s)}</body></html>`);
    w.document.close(); return;
  }
  if (act === 'del-off') { await q(sb.from('availability').delete().eq('id', t.dataset.id)); return load(); }
}


// ---- Interpreter guides (pages/interpreter-guide-*.html): opened on top of this page with ?guide=, no sign-in needed.
// The staff guides have client charges and margin in them, so this dashboard never links to those.
const WORKER_GUIDES = ['bookings', 'timesheets', 'app'];
WORKER_GUIDES.forEach(k => { GUIDE_URL[k] = location.pathname + '?guide=' + k; });
(async () => {
  const k = new URLSearchParams(location.search).get('guide');
  if (!WORKER_GUIDES.includes(k)) return;
  const box = document.createElement('div');
  try {
    const res = await fetch(`https://raw.githubusercontent.com/steveyjones/ClickBSL/main/pages/interpreter-guide-${k}.html?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    box.innerHTML = await res.text();
    document.body.appendChild(box);
  } catch (e) { flash("Sorry, that guide couldn't load. Please refresh the page.", true); }
})();
