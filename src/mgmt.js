// ===== Management (Sarah) =====
const OWNERS = ['Sarah', 'Sabrina', 'Lucy', 'Steve'];
async function LOAD() {
  const [bookings, funding, ledger, interpreters, actions, notes, clients, timesheets, settings, cards] = await Promise.all([
    q(sb.from('bookings').select('*').limit(5000)),
    q(sb.from('funding_accounts').select('*')),
    q(sb.from('ledger_entries').select('*').limit(5000)),
    q(sb.from('people').select('id,first_name,last_name,nrcpd_expiry,dbs_expiry,insurance_expiry,rtw_checked_on,rtw_expiry,employment,contracted_hours_week').contains('roles', ['interpreter'])),
    q(sb.from('meeting_actions').select('*').order('done').order('due_date', { nullsFirst: false })),
    q(sb.from('meeting_notes').select('*').order('created_at', { ascending: false }).limit(5)),
    q(sb.from('people').select('id,created_at').contains('roles', ['client'])),
    q(sb.from('timesheets').select('id,status,submitted_at').in('status', ['submitted', 'confirmed', 'disputed'])),
    q(sb.from('app_settings').select('*').in('key', ['kpi_targets', 'directors', 'finance'])),
    q(sb.from('weekly_scorecards').select('*').order('week_start', { ascending: false }).limit(26)),
  ]);
  const [invoices, health] = await Promise.all([
    q(sb.from('invoices').select('id,status,total,amount_paid,due_date,issue_date,paid_at').in('status', ['sent', 'part_paid', 'paid'])),
    q(sb.from('system_health').select('*').order('checked_at', { ascending: false }).limit(14)),
  ]);
  const fin = (S.me?.roles || []).some(r => ['finance', 'admin'].includes(r));
  const [opex, events, orgs] = fin ? await Promise.all([
    q(sb.from('opex_entries').select('*').order('month', { ascending: false })),
    q(sb.from('payment_events').select('received_at,amount,outcome,item').eq('outcome', 'ok').limit(10000)),
    q(sb.from('organisations').select('id,name')),
  ]) : [[], [], []];
  const cfgS = Object.fromEntries((settings || []).map(r => [r.key, r.value]));
  return { bookings, funding, ledger, interpreters, actions, notes, clients, timesheets, targets: cfgS.kpi_targets || {}, directors: cfgS.directors || {}, finance: cfgS.finance || {}, cards, invoices, health, opex, events, orgs, fin };
}

function period() {
  const p = S.ui.period || 'month', t = today();
  let from, to, prevFrom;
  if (p === 'week') { const dow = (t.getDay() + 6) % 7; from = addDays(t, -dow); to = addDays(from, 7); prevFrom = addDays(from, -7); }
  else if (p === 'year') { from = new Date(t.getFullYear(), 0, 1); to = new Date(t.getFullYear() + 1, 0, 1); prevFrom = new Date(t.getFullYear() - 1, 0, 1); }
  else { from = new Date(t.getFullYear(), t.getMonth(), 1); to = new Date(t.getFullYear(), t.getMonth() + 1, 1); prevFrom = new Date(t.getFullYear(), t.getMonth() - 1, 1); }
  return { p, from, to, prevFrom };
}
// Filled = an interpreter is on it. Imported/agency bookings carry only interpreter_name (no portal account),
// and anything already worked or invoiced was covered.
const isFilled = b => !!(b.interpreter_id || (b.interpreter_name || '').trim() || ['completed', 'timesheet_in', 'invoiced', 'paid'].includes(b.status));
function stats(list) {
  const live = list.filter(b => b.status !== 'cancelled');
  const filled = live.filter(isFilled);
  return {
    n: live.length, mins: live.reduce((s, b) => s + (b.duration_minutes || 0), 0),
    revenue: live.reduce((s, b) => s + Number(b.charge_total || 0), 0),
    fill: live.length ? Math.round(100 * filled.length / live.length) : null,
    cancelled: list.length - live.length, live,
  };
}
const delta = (a, b) => b ? `${a >= b ? '▲' : '▼'} ${Math.abs(Math.round(100 * (a - b) / b))}% vs last` : 'no previous data';

// ---- KPI scorecard ----
const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const monday = d => { const x = d0(d); return addDays(x, -((x.getDay() + 6) % 7)); };
function weekMetrics(D, from) {
  const to = addDays(from, 7), inW = x => x && x >= from && x < to;
  const all = D.bookings.filter(b => inW(startOf(b))), st = stats(all);
  const led = D.ledger.filter(l => inW(pd(l.entry_date || String(l.created_at).slice(0, 10))));
  const charge = led.filter(l => l.entry_type === 'charge').reduce((s, l) => s + Number(l.amount || 0), 0);
  const pay = led.filter(l => l.entry_type === 'interpreter_payout').reduce((s, l) => s + Number(l.amount || 0), 0);
  return {
    bookings: st.n, hours: st.mins, revenue: charge || st.revenue,
    margin: charge ? Math.round(100 * (charge - pay) / charge) : null,
    fill: st.fill, cancel: all.length ? Math.round(100 * st.cancelled / all.length) : null,
    ts_open: from <= today() && today() < to ? D.timesheets.length : null,
    new_clients: D.clients.filter(c => inW(c.created_at ? new Date(c.created_at) : null)).length,
  };
}
const kfmt = (k, v, T) => v == null ? '–' : ({ gbp, hrs, pct: x => x + '%', num }[(T[k] || {}).fmt] || num)(v);
function kRag(k, v, T) {
  const t = T[k]; if (!t || v == null || t.target == null || t.target === '') return '';
  const x = Number(t.target);
  if (t.dir === 'down') return v <= x ? 'g' : v <= x * 1.25 ? 'a' : 'r';
  return v >= x ? 'g' : v >= x * 0.85 ? 'a' : 'r';
}
const dot = r => r ? `<span class="b ${r}">●</span>` : '<span class="muted">–</span>';

function scorecardView(D) {
  const T = D.targets, keys = Object.keys(T);
  const off = S.ui.wk || 0, wk = addDays(monday(today()), 7 * off), wkIso = iso(wk);
  const saved = D.cards.find(c => c.week_start === wkIso);
  const m = saved && off < 0 ? { ...weekMetrics(D, wk), ...saved.metrics } : weekMetrics(D, wk);
  const prev = weekMetrics(D, addDays(wk, -7));
  const hist = [...Array(8)].map((_, i) => addDays(wk, -7 * (7 - i)));
  const histM = hist.map(w => { const c = D.cards.find(x => x.week_start === iso(w)); return c ? { ...weekMetrics(D, w), ...c.metrics } : weekMetrics(D, w); });
  const avg4 = k => { const v = histM.slice(4).map(x => x[k]).filter(x => x != null); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null; };
  const rags = keys.map(k => kRag(k, m[k], T)).filter(Boolean);
  const score = rags.length ? Math.round(100 * rags.filter(r => r === 'g').length / rags.length) : null;
  const wkActions = D.actions.filter(a => a.week_start === wkIso || (!a.done && a.due_date && pd(a.due_date) < addDays(wk, 7) && !a.week_start));
  return `<div class="row" style="justify-content:space-between;margin-bottom:12px"><div><h2 style="margin:0">Week of ${wk.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</h2>
      <div class="muted small">${off === 0 ? 'This week (live)' : off === -1 ? 'Last week' : Math.abs(off) + ' weeks ago'}${saved ? ' · saved ' + new Date(saved.updated_at).toLocaleDateString('en-GB') + (saved.author ? ' by ' + esc(saved.author) : '') : ' · not saved yet'}</div></div>
    <div class="row"><button class="sec" data-act="wk" data-d="-1">← Previous</button><button class="sec" data-act="wk" data-d="1" ${off >= 0 ? 'disabled' : ''}>Next →</button></div></div>
  <div class="tiles">${tile('On target', score == null ? '–' : score + '%', `${rags.filter(r => r === 'g').length} of ${rags.length} KPIs green`, score == null ? '' : score >= 75 ? 'g' : score >= 50 ? 'a' : 'r')}
    ${keys.slice(0, 4).map(k => tile(T[k].label, kfmt(k, m[k], T), 'target ' + kfmt(k, Number(T[k].target), T), kRag(k, m[k], T))).join('')}</div>
  <div class="card"><h2>KPIs</h2><div style="overflow-x:auto"><table><tr><th>KPI</th><th>Target</th><th>This week</th><th></th><th>Last week</th><th>4-wk avg</th>${hist.map(w => `<th class="small muted" style="text-align:center">${w.getDate()}/${w.getMonth() + 1}</th>`).join('')}</tr>
    ${keys.map(k => `<tr><td><b>${esc(T[k].label)}</b></td><td class="muted">${T[k].dir === 'down' ? '≤ ' : '≥ '}${kfmt(k, Number(T[k].target), T)}</td><td><b>${kfmt(k, m[k], T)}</b></td><td>${dot(kRag(k, m[k], T))}</td><td>${kfmt(k, prev[k], T)}</td><td>${kfmt(k, avg4(k), T)}</td>${histM.map(x => `<td style="text-align:center">${dot(kRag(k, x[k], T))}</td>`).join('')}</tr>`).join('')}
  </table></div><p class="muted small">Revenue and margin come from approved timesheets (ledger) where present, otherwise booked charges. Saving a week freezes its figures.</p></div>
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>Weekly review</h2>
      <label class="small"><b>Wins</b></label><textarea id="sc-wins">${esc(saved?.wins || '')}</textarea>
      <label class="small"><b>Issues / blockers</b></label><textarea id="sc-issues">${esc(saved?.issues || '')}</textarea>
      <label class="small"><b>Notes</b></label><textarea id="sc-notes">${esc(saved?.notes || '')}</textarea>
      <div style="margin-top:8px"><button data-act="sc-save" data-w="${wkIso}">${saved ? 'Update scorecard' : 'Save scorecard'}</button></div></div>
    <div class="card"><h2>Actions this week</h2>
      <div class="row" style="margin-bottom:10px"><input id="sa-title" placeholder="New action" style="flex:1;min-width:160px"><select id="sa-owner">${OWNERS.map(o => `<option>${o}</option>`).join('')}</select><input id="sa-due" type="date"><button data-act="sc-action" data-w="${wkIso}">Add</button></div>
      ${wkActions.length ? `<table>${wkActions.map(a => `<tr><td style="width:24px"><input type="checkbox" data-act="toggle-action" data-id="${a.id}" ${a.done ? 'checked' : ''}></td><td style="${a.done ? 'text-decoration:line-through;color:#5a6b86' : ''}">${esc(a.title)}</td><td class="small">${esc(a.owner || '')}</td><td class="small" style="white-space:nowrap">${a.due_date ? (!a.done && daysTo(a.due_date) < 0 ? '<span class="b r">' + fdatey(a.due_date) + '</span>' : fdatey(a.due_date)) : ''}</td></tr>`).join('')}</table>` : '<div class="empty">No actions for this week.</div>'}
      <h2 style="margin-top:18px">Saved weeks</h2>${D.cards.length ? `<table>${D.cards.slice(0, 8).map(c => { const r = keys.map(k => kRag(k, c.metrics[k], T)).filter(Boolean); return `<tr><td>${fdatey(c.week_start)}</td><td>${r.filter(x => x === 'g').length}/${r.length} green</td><td class="muted small">${esc((c.wins || c.notes || '').slice(0, 60))}</td><td><button class="sec" data-act="wk-go" data-w="${c.week_start}">Open</button></td></tr>`; }).join('')}</table>` : '<div class="empty">No weeks saved yet.</div>'}
    </div></div>`;
}
function targetsView(D) {
  const T = D.targets;
  return `<div class="card"><h2>KPI targets</h2><p class="muted small">Green = on target. Amber = within 15% (25% for "lower is better"). Red = beyond that.</p>
    <table><tr><th>KPI</th><th>Target</th><th>Better when</th></tr>
    ${Object.entries(T).map(([k, t]) => `<tr><td><b>${esc(t.label)}</b><div class="muted small">${{ gbp: '£ per week', hrs: 'hours per week', pct: '%', num: 'count per week' }[t.fmt] || ''}</div></td>
      <td style="white-space:nowrap"><input type="number" data-k="${k}" class="kt-target" value="${esc(t.fmt === 'hrs' ? Math.round(t.target / 60) : t.target)}" style="width:90px">${t.fmt === 'hrs' ? ' h' : ''}</td>
      <td><select data-k="${k}" class="kt-dir"><option value="up" ${t.dir !== 'down' ? 'selected' : ''}>Higher</option><option value="down" ${t.dir === 'down' ? 'selected' : ''}>Lower</option></select></td></tr>`).join('')}
    </table><div style="margin-top:10px"><button data-act="kt-save">Save targets</button></div></div>`;
}

function VIEW(D) {
  const tab = S.ui.mtab || 'overview';
  const tabs = `<div class="seg mainnav" style="margin-bottom:14px;flex-wrap:wrap">${[['overview', 'Overview'], ['scorecard', 'Weekly scorecard'], ['targets', 'KPI targets'], ...(D.fin ? [['directors', 'Directors']] : [])].map(([k, l]) => `<button data-act="mtab" data-t="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  if (tab === 'scorecard') return `${tabs}<h1>Management</h1>${scorecardView(D)}`;
  if (tab === 'targets') return `${tabs}<h1>Management</h1>${targetsView(D)}`;
  if (tab === 'directors' && D.fin) return `${tabs}${directorsView(D)}`;
  return tabs + overviewView(D);
}

function overviewView(D) {
  const P = period();
  const inP = (b, f, t) => { const s = startOf(b); return s && s >= f && s < t; };
  const cur = stats(D.bookings.filter(b => inP(b, P.from, P.to)));
  const prev = stats(D.bookings.filter(b => inP(b, P.prevFrom, P.from)));
  const alerts = D.funding.filter(fundAlert);
  const owed = D.ledger.filter(l => l.direction === 'debit' && ['charge', 'minutes_used'].includes(l.entry_type) && ['pending', 'posted', 'invoiced'].includes(l.status)).reduce((s, l) => s + Number(l.amount || 0), 0);
  // Owed: split what is on invoices already sent from charges still in draft invoices or not yet invoiced.
  const sentOwed = (D.invoices || []).filter(i => ['sent', 'part_paid'].includes(i.status)).reduce((s, i) => s + Math.max(0, Number(i.total) - Number(i.amount_paid || 0)), 0);
  const notSent = Math.max(0, owed - sentOwed);
  // Funding left = whole remaining value of every active award. AtW awards usually cover up to 3 years, so this is large.
  const fundAct = D.funding.filter(f => ['active', 'low'].includes(f.status) && f.amount_remaining != null);
  const fundLeft = fundAct.reduce((s, f) => s + Number(f.amount_remaining || 0), 0);
  const gbpShort = v => v >= 1e6 ? '£' + (v / 1e6).toFixed(2) + 'm' : v >= 1e4 ? '£' + Math.round(v / 1e3) + 'k' : gbp(Math.round(v));
  const T = D.targets || {}, fillT = Number(T.fill?.target ?? 90);
  const fillRag = cur.fill == null ? '' : cur.fill >= fillT ? 'g' : cur.fill >= fillT - 15 ? 'a' : 'r';
  // revenue target: the weekly KPI target, scaled to the period shown (week, month or year)
  const revWk = Number(T.revenue?.target || 0), revT = revWk ? Math.round(revWk * (P.to - P.from) / (7 * 864e5)) : 0;
  const revPct = revT ? Math.round(100 * cur.revenue / revT) : null;
  const bySvc = {}, byStatus = {};
  for (const b of cur.live) { bySvc[b.service] = (bySvc[b.service] || 0) + Number(b.charge_total || 0); }
  for (const b of D.bookings.filter(b => inP(b, P.from, P.to))) byStatus[b.status] = (byStatus[b.status] || 0) + 1;
  const maxSvc = Math.max(1, ...Object.values(bySvc)), maxSt = Math.max(1, ...Object.values(byStatus));
  const t0 = today(), w1 = addDays(t0, 8);
  const attention = [
    ...D.bookings.filter(b => !isFilled(b) && b.status !== 'cancelled' && startOf(b) && startOf(b) >= t0 && startOf(b) < w1)
      .map(b => ['r', `Awaiting cover: ${b.reference} · ${b.client_name || ''}`, when(b)]),
    ...alerts.map(f => [fundAlert(f) === 'ending' ? 'a' : 'r', `Funding ${fundAlert(f) === 'ending' ? 'ending' : fundAlert(f)}: ${f.holder_name || f.reference}`, 'ends ' + fdatey(f.end_date)]),
    ...D.interpreters.flatMap(p => [['NRCPD', p.nrcpd_expiry], ['DBS', p.dbs_expiry], ['Insurance', p.insurance_expiry]]
      .filter(([, d]) => { const x = daysTo(d); return x == null || x <= 30; })
      .map(([k, d]) => [daysTo(d) == null || daysTo(d) < 0 ? 'r' : 'a', `${k}: ${[p.first_name, p.last_name].join(' ')}`, d ? fdatey(d) : 'missing'])),
    // right to work: not checked yet, or a time-limited permission ending within 30 days
    ...D.interpreters.filter(p => !p.rtw_checked_on || (p.rtw_expiry && daysTo(p.rtw_expiry) <= 30))
      .map(p => [!p.rtw_checked_on || daysTo(p.rtw_expiry) < 0 ? 'r' : 'a', `Right to work: ${[p.first_name, p.last_name].join(' ')}`, p.rtw_checked_on ? 'ends ' + fdatey(p.rtw_expiry) : 'not checked']),
    ...D.actions.filter(a => !a.done && a.due_date && daysTo(a.due_date) < 0).map(a => ['a', `Overdue action: ${a.title}`, (a.owner || '') + ' · ' + fdatey(a.due_date)]),
  ];
  const score = OWNERS.map(o => { const mine = D.actions.filter(a => a.owner === o); return { o, open: mine.filter(a => !a.done).length, done: mine.filter(a => a.done).length, late: mine.filter(a => !a.done && a.due_date && daysTo(a.due_date) < 0).length }; });
  const plabel = { week: 'This week', month: 'This month', year: 'This year' }[P.p];

  return `<div class="row" style="justify-content:space-between"><div><h1>Management</h1><div class="muted">${plabel}: ${P.from.toLocaleDateString('en-GB')} – ${addDays(P.to, -1).toLocaleDateString('en-GB')}</div></div>
    <div class="seg">${['week', 'month', 'year'].map(p => `<button data-act="period" data-p="${p}" class="${P.p === p ? 'on' : ''}">${label(p)}</button>`).join('')}</div></div>
  <div class="tiles">
    ${tile('Bookings', num(cur.n), delta(cur.n, prev.n))}
    ${tile('Hours booked', hrs(cur.mins), delta(cur.mins, prev.mins))}
    ${tile('Revenue (booked)', gbp(cur.revenue), revT ? `${revPct}% of ${gbp(revT)} target · ${delta(cur.revenue, prev.revenue)}` : delta(cur.revenue, prev.revenue), revT ? (revPct >= 100 ? 'g' : 'a') : '')}
    ${tile('Fill rate', cur.fill == null ? '–' : cur.fill + '%', 'target ' + fillT + '%', fillRag)}
    ${tile('Cancellations', num(cur.cancelled), cur.n + cur.cancelled ? Math.round(100 * cur.cancelled / (cur.n + cur.cancelled)) + '% of bookings' : '', cur.cancelled ? 'a' : 'g')}
    ${tile('Funding alerts', alerts.length, `${gbpShort(fundLeft)} left on ${fundAct.length} active award${fundAct.length === 1 ? '' : 's'} (whole award terms, up to 3 years)`, alerts.length ? 'a' : 'g')}
    ${tile('Owed to ClickBSL', gbp(owed), `${gbp(sentOwed)} on sent invoices · ${gbp(notSent)} not sent yet`, owed ? 'a' : 'g')}
  </div>
  ${financeCard(D, P)}
  <div class="grid g3">
    <div class="card"><h2>Revenue by service</h2>${Object.keys(bySvc).length ? Object.entries(bySvc).map(([k, v]) => `<div class="hbar"><div>${svc(k)}</div><div class="bar"><i style="width:${100 * v / maxSvc}%"></i></div><div><b>${gbp(v)}</b></div></div>`).join('') : '<div class="empty">No priced bookings in this period.</div>'}
      <p class="muted small">Revenue only counts bookings with a charge set.</p></div>
    <div class="card"><h2>Bookings by status</h2>${Object.keys(byStatus).length ? Object.entries(byStatus).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<div class="hbar"><div>${label(k)}</div><div class="bar"><i style="width:${100 * v / maxSt}%;background:${k === 'cancelled' ? '#d43b3b' : '#004899'}"></i></div><div><b>${v}</b></div></div>`).join('') : '<div class="empty">No bookings in this period.</div>'}</div>
    <div class="card"><h2>Scorecard</h2><table><tr><th>Owner</th><th>Open</th><th>Done</th><th>Overdue</th></tr>
      ${score.map(s => `<tr><td><b>${s.o}</b></td><td>${s.open}</td><td>${s.done}</td><td>${s.late ? `<span class="b r">${s.late}</span>` : '<span class="b g">0</span>'}</td></tr>`).join('')}</table>
      <p class="muted small">Based on meeting actions below.</p></div>
  </div>
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>Needs attention</h2>${attention.length ? `<table>${attention.map(([r, t, s]) => `<tr><td style="width:14px"><span class="b ${r}">●</span></td><td>${esc(t)}</td><td class="muted small" style="white-space:nowrap">${esc(s)}</td></tr>`).join('')}</table>` : '<div class="empty">Nothing needs attention.</div>'}</div>
    <div class="card"><h2>Meeting actions</h2>
      <div class="row" style="margin-bottom:10px"><input id="ma-title" placeholder="New action" style="flex:1;min-width:180px"><select id="ma-owner">${OWNERS.map(o => `<option>${o}</option>`).join('')}</select><input id="ma-due" type="date"><button data-act="add-action">Add</button></div>
      ${D.actions.length ? `<table>${D.actions.map(a => `<tr><td style="width:24px"><input type="checkbox" data-act="toggle-action" data-id="${a.id}" ${a.done ? 'checked' : ''}></td><td style="${a.done ? 'text-decoration:line-through;color:#5a6b86' : ''}">${esc(a.title)}</td><td class="small">${esc(a.owner || '')}</td><td class="small ${!a.done && a.due_date && daysTo(a.due_date) < 0 ? '' : 'muted'}" style="white-space:nowrap">${a.due_date ? fdatey(a.due_date) : ''}</td></tr>`).join('')}</table>` : '<div class="empty">No actions yet.</div>'}
      <h2 style="margin-top:18px">Meeting notes</h2><textarea id="mn-body" placeholder="Notes from this week's meeting"></textarea><div style="margin-top:8px"><button class="sec" data-act="add-note">Save note</button></div>
      ${D.notes.map(n => `<div class="msg small"><b>${new Date(n.created_at).toLocaleDateString('en-GB')}${n.author ? ' · ' + esc(n.author) : ''}</b><br>${esc(n.body).replace(/\n/g, '<br>')}</div>`).join('')}
    </div>
  </div>`;
}

// ---- finance summary + overnight system check ----
function financeCard(D, P) {
  const a = iso(P.from), z = iso(addDays(P.to, -1)), pa = iso(P.prevFrom), pz = iso(addDays(P.from, -1));
  const fig = (x, y) => {
    const inR = l => l.status !== 'void' && l.entry_date >= x && l.entry_date <= y;
    const rev = D.ledger.filter(l => ['charge', 'adjustment'].includes(l.entry_type) && inR(l)).reduce((s, l) => s + (l.direction === 'credit' ? -1 : 1) * Number(l.amount || 0), 0);
    const cost = D.ledger.filter(l => l.entry_type === 'interpreter_payout' && inR(l)).reduce((s, l) => s + (l.direction === 'debit' ? -1 : 1) * Number(l.amount || 0), 0);
    return { rev, cost, margin: rev - cost, pct: rev ? Math.round(100 * (rev - cost) / rev) : null };
  };
  const f = fig(a, z), pf = fig(pa, pz);
  const open = (D.invoices || []).filter(i => ['sent', 'part_paid'].includes(i.status));
  const unpaid = open.reduce((s, i) => s + Math.max(0, Number(i.total) - Number(i.amount_paid || 0)), 0);
  const overdue = open.filter(i => i.due_date && daysTo(i.due_date) < 0);
  const payOwed = D.ledger.filter(l => l.entry_type === 'interpreter_payout' && ['pending', 'invoiced'].includes(l.status)).reduce((s, l) => s + (l.direction === 'debit' ? -1 : 1) * Number(l.amount || 0), 0);
  const h = (D.health || [])[0], last7 = (D.health || []).slice(0, 7);
  const ago = h ? Math.round((Date.now() - new Date(h.checked_at)) / 36e5) : null;
  return `<div class="grid g2" style="margin-bottom:16px">
    <div class="card"><h2>Finance</h2><div class="tiles" style="margin:0">
      ${tile('Revenue (approved)', gbp(Math.round(f.rev)), delta(f.rev, pf.rev))}
      ${tile('Margin', f.pct == null ? '–' : f.pct + '%', gbp(Math.round(f.margin)) + ' after interpreter pay', f.pct == null ? '' : f.pct >= 25 ? 'g' : f.pct >= 15 ? 'a' : 'r')}
      ${tile('Unpaid invoices', gbp(Math.round(unpaid)), open.length + ' invoice' + (open.length === 1 ? '' : 's'), unpaid ? 'a' : 'g')}
      ${tile('Overdue', overdue.length, overdue.length ? gbp(Math.round(overdue.reduce((s, i) => s + Number(i.total) - Number(i.amount_paid || 0), 0))) + ' late' : 'none late', overdue.length ? 'r' : 'g')}
      ${tile('Interpreter pay owed', gbp(Math.round(payOwed)), 'approved, not yet paid')}
    </div><p class="muted small">From approved timesheets and issued invoices. Details on the Finance page.</p></div>
    <div class="card"><h2>System health</h2>${h ? `<div class="row" style="gap:10px;align-items:center"><span class="b ${h.ok ? 'g' : 'r'}">${h.ok ? 'All clear' : (h.problems || []).length + ' to look at'}</span><span class="muted small">checked ${ago < 1 ? 'within the hour' : ago < 48 ? ago + 'h ago' : fdatey(h.checked_at.slice(0, 10))}</span>
      <span style="margin-left:auto">${last7.slice().reverse().map(x => `<span class="b ${x.ok ? 'g' : 'r'}" title="${new Date(x.checked_at).toLocaleDateString('en-GB')}">●</span>`).join(' ')}</span></div>
      ${h.ok ? '<p class="muted small">CRM sync, background jobs, invoices and payments were all working at the last check.</p>' : `<table style="margin-top:8px">${h.problems.map(p => `<tr><td><b>${esc(p.area)}</b><div class="muted small">${esc(String(p.detail || '').slice(0, 220))}</div></td><td style="text-align:right"><span class="b r">${esc(p.count)}</span></td></tr>`).join('')}</table>`}` : '<div class="empty">The first overnight check runs at 5:41am.</div>'}
      <p class="muted small">Checked every night. Finance gets an email only when something needs attention.</p></div>
  </div>`;
}


// ---------- Directors: strategic view (finance/admin only) ----------
const OPEX_CATS = ['Management salaries', 'Administrative salaries', 'Marketing', 'HR', 'Accountancy', 'Software subscriptions', 'Technology development', 'Hosting', 'Insurance', 'Other overheads'];
const ym = d => String(d || '').slice(0, 7);
function dirMonth(D, m) {
  const inM = d => ym(d) === m;
  const led = D.ledger.filter(l => l.status !== 'void' && inM(l.entry_date));
  const services = led.filter(l => ['charge', 'adjustment'].includes(l.entry_type)).reduce((s, l) => s + (l.direction === 'credit' ? -1 : 1) * Number(l.amount || 0), 0);
  const plans = (D.events || []).filter(e => inM(e.received_at)).reduce((s, e) => s + Number(e.amount || 0), 0);
  const pay = led.filter(l => l.entry_type === 'interpreter_payout').reduce((s, l) => s + (l.direction === 'debit' ? -1 : 1) * Number(l.amount || 0), 0);
  const internal = D.bookings.filter(b => inM(b.start_date) && b.internal_cost).reduce((s, b) => s + Number(b.internal_cost), 0);
  const revenue = services + plans, contribution = revenue - pay - internal;
  const opex = (D.opex || []).filter(o => inM(o.month)).reduce((s, o) => s + Number(o.amount), 0);
  const cash = (D.invoices || []).filter(i => i.paid_at && inM(i.paid_at)).reduce((s, i) => s + Number(i.amount_paid || 0), 0) + plans;
  return { m, services, plans, revenue, pay, internal, contribution, pct: revenue ? Math.round(100 * contribution / revenue) : null, opex, profit: contribution - opex, cash };
}
function directorsView(D) {
  const yr = Number(S.ui.dyear || new Date().getFullYear()), nowM = iso(today()).slice(0, 7);
  const months = Array.from({ length: 12 }, (_, i) => `${yr}-${String(i + 1).padStart(2, '0')}`);
  const rows = months.map(m => dirMonth(D, m)), past = rows.filter(r => r.m <= nowM);
  const sum = k => past.reduce((s, r) => s + r[k], 0);
  const T = D.directors || {}, bRev = Number(T.revenue_budget_monthly || 0), bOpex = Number(T.opex_budget_monthly || 0), tgt = Number(T.contribution_target_pct ?? 30);
  const rev = sum('revenue'), con = sum('contribution'), opx = sum('opex'), cash = sum('cash');
  const open = (D.invoices || []).filter(i => ['sent', 'part_paid'].includes(i.status)), owing = i => Number(i.total) - Number(i.amount_paid || 0);
  const debt = open.reduce((s, i) => s + owing(i), 0), overdue = open.filter(i => i.due_date && daysTo(i.due_date) < 0);
  const subs = D.funding.filter(f => f.funding_type === 'subscription' && ['active', 'low'].includes(f.status));
  const subsByMonth = m => D.funding.filter(f => f.funding_type === 'subscription' && ym(f.start_date || f.created_at) <= m && (!f.end_date || ym(f.end_date) >= m)).length;
  const newClients = m => D.clients.filter(c => ym(c.created_at) === m).length;
  const ytd = b => b.start_date && b.start_date.slice(0, 4) === String(yr) && ['completed', 'invoiced', 'paid'].includes(b.status);
  const done = D.bookings.filter(ytd);
  const contrib = b => Number(b.charge_total || 0) - Number(b.interpreter_fee || 0) - Number(b.internal_cost || 0);
  const orgRows = (D.orgs || []).map(o => { const bs = done.filter(b => b.organisation_id === o.id), r = bs.reduce((s, b) => s + Number(b.charge_total || 0), 0), c = bs.reduce((s, b) => s + contrib(b), 0);
    return { o, n: bs.length, r, pct: r ? Math.round(100 * c / r) : null, debt: open.filter(i => i.organisation_id === o.id).reduce((s, i) => s + owing(i), 0) }; }).filter(x => x.n || x.debt).sort((a, b) => b.r - a.r);
  const weeksYtd = Math.max(1, ((yr < new Date().getFullYear() ? new Date(yr, 11, 31) : new Date()) - new Date(yr, 0, 1)) / 6048e5);
  const proRows = D.interpreters.map(p => { const bs = done.filter(b => b.interpreter_id === p.id || b.coworker_id === p.id); return { p, hrs: bs.reduce((s, b) => s + Number(b.actual_minutes || b.duration_minutes || 0), 0) / 60, r: bs.reduce((s, b) => s + Number(b.charge_total || 0), 0) }; }).filter(x => x.hrs || (x.p.employment === 'employed' && x.p.contracted_hours_week)).sort((a, b) => b.hrs - a.hrs);
  const lowMargin = done.filter(b => Number(b.charge_total) > 0 && 100 * contrib(b) / Number(b.charge_total) < tgt);
  const overbooked = D.funding.filter(f => fundAlert(f) === 'overbooked'), ending = D.funding.filter(f => ['active', 'low'].includes(f.status) && f.end_date && daysTo(f.end_date) >= 0 && daysTo(f.end_date) <= 30);
  const docs = D.interpreters.filter(p => ['nrcpd_expiry', 'dbs_expiry', 'insurance_expiry', 'rtw_expiry'].some(k => p[k] && daysTo(p[k]) <= 30));
  const h = (D.health || [])[0];
  const risks = [
    overdue.length && [`${overdue.length} overdue invoice${overdue.length === 1 ? '' : 's'}`, gbp(Math.round(overdue.reduce((s, i) => s + owing(i), 0))) + ' late'],
    overbooked.length && [`${overbooked.length} funding account${overbooked.length === 1 ? '' : 's'} overbooked`, 'booked sessions need more than is left'],
    ending.length && [`${ending.length} award${ending.length === 1 ? '' : 's'} ending within 30 days`, 'renewal needed to keep support going'],
    lowMargin.length && [`${lowMargin.length} session${lowMargin.length === 1 ? '' : 's'} below the ${tgt}% target this year`, gbp(Math.round(lowMargin.reduce((s, b) => s + Number(b.charge_total), 0))) + ' of revenue'],
    docs.length && [`${docs.length} interpreter${docs.length === 1 ? '' : 's'} with documents expiring within 30 days`, 'could block allocation'],
    D.bookings.filter(b => b.margin_approved_at && b.margin_approved_at.slice(0, 4) === String(yr)).length && [`${D.bookings.filter(b => b.margin_approved_at && b.margin_approved_at.slice(0, 4) === String(yr)).length} booking(s) approved below the target margin`, 'reasons are on each booking and in the change history'],
    h && !h.ok && ['Overnight system check found problems', (h.problems || []).map(p => p.area).join(', ')],
    bRev && rev < bRev * past.length * 0.9 && ['Revenue more than 10% behind budget', gbp(Math.round(rev - bRev * past.length)) + ' year to date'],
  ].filter(Boolean);
  const pctCls = p => p == null ? '' : p >= tgt ? 'g' : p >= tgt - 10 ? 'a' : 'r';
  const money0 = v => gbp(Math.round(v));
  return `<div class="row" style="justify-content:space-between;align-items:end"><div><h1 style="margin-bottom:0">Directors</h1><div class="muted">Strategic view for ${yr} · year to date to ${new Date().toLocaleDateString('en-GB', { month: 'long' })}</div></div>
    <select data-change="dyear">${[yr - 1, yr, yr + 1].map(y => `<option ${y === yr ? 'selected' : ''}>${y}</option>`).join('')}</select></div>
  <div class="tiles">
    ${tile('Revenue', money0(rev), bRev ? `${Math.round(100 * rev / (bRev * past.length || 1))}% of budget (${money0(bRev * past.length)})` : 'set a budget below', bRev ? (rev >= bRev * past.length ? 'g' : rev >= bRev * past.length * 0.9 ? 'a' : 'r') : '')}
    ${tile('Gross contribution', money0(con), (rev ? Math.round(100 * con / rev) + '%' : '–') + ' · target ' + tgt + '%', pctCls(rev ? Math.round(100 * con / rev) : null))}
    ${tile('Operating costs', money0(opx), bOpex ? 'budget ' + money0(bOpex * past.length) : 'entered below', bOpex ? (opx <= bOpex * past.length ? 'g' : 'r') : '')}
    ${tile('Operating profit', money0(con - opx), 'contribution less operating costs', con - opx >= 0 ? 'g' : 'r')}
    ${tile('Cash in', money0(cash), 'invoices paid + minutes and plans')}
    ${tile('Outstanding debt', money0(debt), overdue.length ? overdue.length + ' overdue' : 'nothing overdue', overdue.length ? 'r' : 'g')}
    ${tile('Subscribers', subs.length, T.subscribers_target ? 'target ' + T.subscribers_target : 'active Home plans', T.subscribers_target ? (subs.length >= T.subscribers_target ? 'g' : 'a') : '')}
  </div>
  <div class="card"><h2>Financial risks</h2>${risks.length ? `<table>${risks.map(([a, b]) => `<tr><td><b>${esc(a)}</b></td><td class="muted small">${esc(b)}</td></tr>`).join('')}</table>` : '<div class="empty">Nothing flagged.</div>'}</div>
  <div class="card" style="margin-top:16px"><h2>Month by month</h2><div class="tscroll wide"><table><tr><th>Month</th><th>Sessions</th><th>Minutes &amp; plans</th><th>Revenue</th><th>Budget</th><th>Direct costs</th><th>Contribution</th><th>Operating costs</th><th>Profit</th><th>Cash in</th></tr>
    ${rows.map(r => `<tr${r.m > nowM ? ' class="muted"' : ''}><td>${new Date(r.m + '-15').toLocaleDateString('en-GB', { month: 'short' })}</td><td>${money0(r.services)}</td><td>${money0(r.plans)}</td><td><b>${money0(r.revenue)}</b></td><td class="muted">${bRev ? money0(bRev) : '–'}</td><td>${money0(r.pay + r.internal)}</td><td>${money0(r.contribution)} ${r.pct == null ? '' : `<span class="b ${pctCls(r.pct)}">${r.pct}%</span>`}</td><td>${money0(r.opex)}</td><td>${money0(r.profit)}</td><td>${money0(r.cash)}</td></tr>`).join('')}
    <tr><td><b>Year to date</b></td><td><b>${money0(sum('services'))}</b></td><td><b>${money0(sum('plans'))}</b></td><td><b>${money0(rev)}</b></td><td>${bRev ? money0(bRev * past.length) : '–'}</td><td><b>${money0(sum('pay') + sum('internal'))}</b></td><td><b>${money0(con)}</b></td><td><b>${money0(opx)}</b></td><td><b>${money0(con - opx)}</b></td><td><b>${money0(cash)}</b></td></tr></table></div>
    <p class="muted small">Direct costs are freelance pay plus employed interpreters' internal cost (from their pay card), so salaries aren't counted twice. Operating costs are what you enter below.</p></div>
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>Contract performance</h2>${orgRows.length ? `<table><tr><th>Organisation</th><th>Sessions</th><th>Revenue</th><th>Margin</th><th>Owed</th></tr>${orgRows.map(x => `<tr><td>${esc(x.o.name)}</td><td>${x.n}</td><td>${money0(x.r)}</td><td>${x.pct == null ? '–' : `<span class="b ${pctCls(x.pct)}">${x.pct}%</span>`}</td><td>${x.debt ? money0(x.debt) : '–'}</td></tr>`).join('')}</table>` : '<div class="empty">No organisation work yet this year.</div>'}</div>
    <div class="card"><h2>Growth</h2><table><tr><th>Month</th><th>New clients</th><th>Subscribers</th></tr>${months.filter(m => m <= nowM).slice(-6).map(m => `<tr><td>${new Date(m + '-15').toLocaleDateString('en-GB', { month: 'short', year: 'numeric' })}</td><td>${newClients(m)}</td><td>${subsByMonth(m)}</td></tr>`).join('')}</table></div>
    <div class="card"><h2>Professional utilisation</h2>${proRows.length ? `<table><tr><th>Professional</th><th>Hours delivered</th><th>Contracted</th><th>Utilisation</th><th>Revenue</th></tr>${proRows.map(x => { const c = x.p.employment === 'employed' && Number(x.p.contracted_hours_week) ? Number(x.p.contracted_hours_week) * weeksYtd : null, u = c ? Math.round(100 * x.hrs / c) : null;
        return `<tr><td>${esc([x.p.first_name, x.p.last_name].filter(Boolean).join(' '))}${x.p.employment === 'employed' ? ' <span class="b">Employed</span>' : ''}</td><td>${x.hrs.toFixed(1)}</td><td>${c ? c.toFixed(0) : '–'}</td><td>${u == null ? '–' : `<span class="b ${u >= 70 ? 'g' : u >= 50 ? 'a' : 'r'}">${u}%</span>`}</td><td>${money0(x.r)}</td></tr>`; }).join('')}</table>` : '<div class="empty">No completed sessions yet this year.</div>'}
      <p class="muted small">Utilisation = hours delivered ÷ contracted hours so far this year (employed interpreters; set contracted hours in Finance → Rate cards &amp; pay). Annual leave and training aren't deducted yet.</p></div>
    <div class="card"><h2>Operating costs</h2>
      <div class="row" style="gap:8px;flex-wrap:wrap;align-items:end">
        <label class="small">Month<br><input id="ox-m" type="month" value="${nowM}"></label>
        <label class="small">Category<br><select id="ox-c">${OPEX_CATS.map(c => `<option>${c}</option>`).join('')}</select></label>
        <label class="small">Amount (£)<br><input id="ox-a" type="number" min="0" step="0.01" style="width:100px"></label>
        <label class="small" style="flex:1">Note<br><input id="ox-n" style="width:100%"></label>
        <button class="sm" data-act="ox-add">Add</button></div>
      ${(() => { const yrO = (D.opex || []).filter(o => o.month.slice(0, 4) === String(yr)); const by = {}; yrO.forEach(o => { by[o.category] = (by[o.category] || 0) + Number(o.amount); });
        return Object.keys(by).length ? `<table style="margin-top:10px">${Object.entries(by).sort((a, b) => b[1] - a[1]).map(([c, v]) => `<tr><td>${esc(c)}</td><td>${money0(v)}</td></tr>`).join('')}</table>` : '<div class="empty">No operating costs entered for ' + yr + '.</div>'; })()}</div>
  </div>
  <div class="card" style="margin-top:16px"><h2>Budget and targets</h2><div class="grid g3">
    <label class="small">Monthly revenue budget (£)<br><input id="dt-rev" type="number" min="0" value="${esc(T.revenue_budget_monthly ?? '')}"></label>
    <label class="small">Monthly operating cost budget (£)<br><input id="dt-opex" type="number" min="0" value="${esc(T.opex_budget_monthly ?? '')}"></label>
    <label class="small">Contribution target (%)<br><input id="dt-pct" type="number" min="0" max="90" value="${esc(tgt)}"></label>
    <label class="small">Subscriber target<br><input id="dt-subs" type="number" min="0" value="${esc(T.subscribers_target ?? '')}"></label></div>
    <div style="margin-top:10px"><button class="sm" data-act="dt-save">Save targets</button></div></div>`;
}

async function ACT(act, t) {
  if (act === 'mtab') { S.ui.mtab = t.dataset.t; return draw(); }
  if (act === 'dyear') { S.ui.dyear = t.value; return draw(); }
  if (act === 'ox-add') {
    const g = id => root.querySelector('#' + id), a = Number(g('ox-a').value);
    if (!g('ox-m').value || !(a > 0)) return flash('Choose the month and enter an amount.', true);
    const { error } = await sb.from('opex_entries').insert({ month: g('ox-m').value + '-01', category: g('ox-c').value, amount: a, note: g('ox-n').value.trim() || null });
    if (error) return flash(error.message, true);
    await load(); return flash('Operating cost added.');
  }
  if (act === 'dt-save') {
    const nv = id => { const v = root.querySelector('#' + id).value; return v === '' ? null : Number(v); };
    const value = { ...(S.data.directors || {}), revenue_budget_monthly: nv('dt-rev'), opex_budget_monthly: nv('dt-opex'), contribution_target_pct: nv('dt-pct') ?? 30, subscribers_target: nv('dt-subs') };
    const { error } = await sb.from('app_settings').update({ value }).eq('key', 'directors');
    if (error) return flash(error.message, true);
    await load(); return flash('Targets saved.');
  }

  if (act === 'wk') { S.ui.wk = Math.min(0, (S.ui.wk || 0) + Number(t.dataset.d)); return draw(); }
  if (act === 'wk-go') { S.ui.wk = Math.round((pd(t.dataset.w) - monday(today())) / 6048e5); return draw(); }
  if (act === 'sc-save') {
    const D = S.data, w = pd(t.dataset.w);
    await q(sb.from('weekly_scorecards').upsert({ week_start: t.dataset.w, metrics: weekMetrics(D, w), targets: D.targets,
      wins: root.querySelector('#sc-wins').value.trim() || null, issues: root.querySelector('#sc-issues').value.trim() || null,
      notes: root.querySelector('#sc-notes').value.trim() || null, author: S.me.first_name, updated_at: new Date().toISOString() }, { onConflict: 'week_start' }));
    await load(); return flash('Scorecard saved.');
  }
  if (act === 'sc-action') {
    const title = root.querySelector('#sa-title').value.trim(); if (!title) return;
    await q(sb.from('meeting_actions').insert({ title, owner: root.querySelector('#sa-owner').value, due_date: root.querySelector('#sa-due').value || null, week_start: t.dataset.w }));
    return load();
  }
  if (act === 'kt-save') {
    const T = JSON.parse(JSON.stringify(S.data.targets));
    root.querySelectorAll('.kt-target').forEach(i => { const k = i.dataset.k, v = Number(i.value); T[k].target = T[k].fmt === 'hrs' ? v * 60 : v; });
    root.querySelectorAll('.kt-dir').forEach(i => { T[i.dataset.k].dir = i.value; });
    await q(sb.from('app_settings').upsert({ key: 'kpi_targets', value: T, updated_at: new Date().toISOString() }));
    await load(); return flash('Targets saved.');
  }
  if (act === 'period') { S.ui.period = t.dataset.p; return draw(); }
  if (act === 'add-action') {
    const title = root.querySelector('#ma-title').value.trim(); if (!title) return;
    await q(sb.from('meeting_actions').insert({ title, owner: root.querySelector('#ma-owner').value, due_date: root.querySelector('#ma-due').value || null }));
    return load();
  }
  if (act === 'toggle-action') { await q(sb.from('meeting_actions').update({ done: t.checked }).eq('id', t.dataset.id)); return load(); }
  if (act === 'add-note') {
    const body = root.querySelector('#mn-body').value.trim(); if (!body) return;
    await q(sb.from('meeting_notes').insert({ body, author: S.me.first_name }));
    return load();
  }
}
