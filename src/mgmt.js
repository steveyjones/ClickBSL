// ===== Management (Sarah) =====
const OWNERS = ['Sarah', 'Sabrina', 'Lucy', 'Steve'];
async function LOAD() {
  const [bookings, funding, ledger, interpreters, actions, notes, clients, timesheets, settings, cards] = await Promise.all([
    q(sb.from('bookings').select('*').limit(5000)),
    q(sb.from('funding_accounts').select('*')),
    q(sb.from('ledger_entries').select('*').limit(5000)),
    q(sb.from('people').select('id,first_name,last_name,nrcpd_expiry,dbs_expiry,insurance_expiry').contains('roles', ['interpreter'])),
    q(sb.from('meeting_actions').select('*').order('done').order('due_date', { nullsFirst: false })),
    q(sb.from('meeting_notes').select('*').order('created_at', { ascending: false }).limit(5)),
    q(sb.from('people').select('id,created_at').contains('roles', ['client'])),
    q(sb.from('timesheets').select('id,status,submitted_at').in('status', ['submitted', 'confirmed', 'disputed'])),
    q(sb.from('app_settings').select('*').eq('key', 'kpi_targets')),
    q(sb.from('weekly_scorecards').select('*').order('week_start', { ascending: false }).limit(26)),
  ]);
  const [invoices, health] = await Promise.all([
    q(sb.from('invoices').select('id,status,total,amount_paid,due_date,issue_date,paid_at').in('status', ['sent', 'part_paid', 'paid'])),
    q(sb.from('system_health').select('*').order('checked_at', { ascending: false }).limit(14)),
  ]);
  return { bookings, funding, ledger, interpreters, actions, notes, clients, timesheets, targets: settings[0]?.value || {}, cards, invoices, health };
}

function period() {
  const p = S.ui.period || 'month', t = today();
  let from, to, prevFrom;
  if (p === 'week') { const dow = (t.getDay() + 6) % 7; from = addDays(t, -dow); to = addDays(from, 7); prevFrom = addDays(from, -7); }
  else if (p === 'year') { from = new Date(t.getFullYear(), 0, 1); to = new Date(t.getFullYear() + 1, 0, 1); prevFrom = new Date(t.getFullYear() - 1, 0, 1); }
  else { from = new Date(t.getFullYear(), t.getMonth(), 1); to = new Date(t.getFullYear(), t.getMonth() + 1, 1); prevFrom = new Date(t.getFullYear(), t.getMonth() - 1, 1); }
  return { p, from, to, prevFrom };
}
function stats(list) {
  const live = list.filter(b => b.status !== 'cancelled');
  const filled = live.filter(b => b.interpreter_id);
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
      <td><input type="number" data-k="${k}" class="kt-target" value="${esc(t.fmt === 'hrs' ? Math.round(t.target / 60) : t.target)}" style="width:110px">${t.fmt === 'hrs' ? ' h' : ''}</td>
      <td><select data-k="${k}" class="kt-dir"><option value="up" ${t.dir !== 'down' ? 'selected' : ''}>Higher</option><option value="down" ${t.dir === 'down' ? 'selected' : ''}>Lower</option></select></td></tr>`).join('')}
    </table><div style="margin-top:10px"><button data-act="kt-save">Save targets</button></div></div>`;
}

function VIEW(D) {
  const tab = S.ui.mtab || 'overview';
  const tabs = `<div class="seg" style="margin-bottom:14px">${[['overview', 'Overview'], ['scorecard', 'Weekly scorecard'], ['targets', 'KPI targets']].map(([k, l]) => `<button data-act="mtab" data-t="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  if (tab === 'scorecard') return `${tabs}<h1>Management</h1>${scorecardView(D)}`;
  if (tab === 'targets') return `${tabs}<h1>Management</h1>${targetsView(D)}`;
  return tabs + overviewView(D);
}

function overviewView(D) {
  const P = period();
  const inP = (b, f, t) => { const s = startOf(b); return s && s >= f && s < t; };
  const cur = stats(D.bookings.filter(b => inP(b, P.from, P.to)));
  const prev = stats(D.bookings.filter(b => inP(b, P.prevFrom, P.from)));
  const alerts = D.funding.filter(fundAlert);
  const owed = D.ledger.filter(l => l.direction === 'debit' && ['charge', 'minutes_used'].includes(l.entry_type) && ['pending', 'posted', 'invoiced'].includes(l.status)).reduce((s, l) => s + Number(l.amount || 0), 0);
  const fundLeft = D.funding.filter(f => ['active', 'low'].includes(f.status)).reduce((s, f) => s + Number(f.amount_remaining || 0), 0);
  const fillRag = cur.fill == null ? '' : cur.fill >= 90 ? 'g' : cur.fill >= 75 ? 'a' : 'r';
  const bySvc = {}, byStatus = {};
  for (const b of cur.live) { bySvc[b.service] = (bySvc[b.service] || 0) + Number(b.charge_total || 0); }
  for (const b of D.bookings.filter(b => inP(b, P.from, P.to))) byStatus[b.status] = (byStatus[b.status] || 0) + 1;
  const maxSvc = Math.max(1, ...Object.values(bySvc)), maxSt = Math.max(1, ...Object.values(byStatus));
  const t0 = today(), w1 = addDays(t0, 8);
  const attention = [
    ...D.bookings.filter(b => !b.interpreter_id && !['cancelled', 'completed', 'timesheet_in', 'invoiced', 'paid'].includes(b.status) && startOf(b) && startOf(b) >= t0 && startOf(b) < w1)
      .map(b => ['r', `Unfilled: ${b.reference} · ${b.client_name || ''}`, when(b)]),
    ...alerts.map(f => [fundAlert(f) === 'ending' ? 'a' : 'r', `Funding ${fundAlert(f) === 'ending' ? 'ending' : fundAlert(f)}: ${f.holder_name || f.reference}`, 'ends ' + fdatey(f.end_date)]),
    ...D.interpreters.flatMap(p => [['NRCPD', p.nrcpd_expiry], ['DBS', p.dbs_expiry], ['Insurance', p.insurance_expiry]]
      .filter(([, d]) => { const x = daysTo(d); return x == null || x <= 30; })
      .map(([k, d]) => [daysTo(d) == null || daysTo(d) < 0 ? 'r' : 'a', `${k}: ${[p.first_name, p.last_name].join(' ')}`, d ? fdatey(d) : 'missing'])),
    ...D.actions.filter(a => !a.done && a.due_date && daysTo(a.due_date) < 0).map(a => ['a', `Overdue action: ${a.title}`, (a.owner || '') + ' · ' + fdatey(a.due_date)]),
  ];
  const score = OWNERS.map(o => { const mine = D.actions.filter(a => a.owner === o); return { o, open: mine.filter(a => !a.done).length, done: mine.filter(a => a.done).length, late: mine.filter(a => !a.done && a.due_date && daysTo(a.due_date) < 0).length }; });
  const plabel = { week: 'This week', month: 'This month', year: 'This year' }[P.p];

  return `<div class="row" style="justify-content:space-between"><div><h1>Management</h1><div class="muted">${plabel}: ${P.from.toLocaleDateString('en-GB')} – ${addDays(P.to, -1).toLocaleDateString('en-GB')}</div></div>
    <div class="seg">${['week', 'month', 'year'].map(p => `<button data-act="period" data-p="${p}" class="${P.p === p ? 'on' : ''}">${label(p)}</button>`).join('')}</div></div>
  <div class="tiles">
    ${tile('Bookings', num(cur.n), delta(cur.n, prev.n))}
    ${tile('Hours booked', hrs(cur.mins), delta(cur.mins, prev.mins))}
    ${tile('Revenue (booked)', gbp(cur.revenue), delta(cur.revenue, prev.revenue))}
    ${tile('Fill rate', cur.fill == null ? '–' : cur.fill + '%', 'target 90%', fillRag)}
    ${tile('Cancellations', num(cur.cancelled), cur.n + cur.cancelled ? Math.round(100 * cur.cancelled / (cur.n + cur.cancelled)) + '% of bookings' : '', cur.cancelled ? 'a' : 'g')}
    ${tile('Funding alerts', alerts.length, gbp(fundLeft) + ' funding left across clients', alerts.length ? 'a' : 'g')}
    ${tile('Owed to ClickBSL', gbp(owed), 'charges not yet paid', owed ? 'a' : 'g')}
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

async function ACT(act, t) {
  if (act === 'mtab') { S.ui.mtab = t.dataset.t; return draw(); }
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
