// ===== Management (Sarah) =====
const OWNERS = ['Sarah', 'Sabrina', 'Lucy', 'Steve'];
async function LOAD() {
  const [bookings, funding, ledger, interpreters, actions, notes] = await Promise.all([
    q(sb.from('bookings').select('*').limit(5000)),
    q(sb.from('funding_accounts').select('*')),
    q(sb.from('ledger_entries').select('*').limit(5000)),
    q(sb.from('people').select('id,first_name,last_name,nrcpd_expiry,dbs_expiry,insurance_expiry').contains('roles', ['interpreter'])),
    q(sb.from('meeting_actions').select('*').order('done').order('due_date', { nullsFirst: false })),
    q(sb.from('meeting_notes').select('*').order('created_at', { ascending: false }).limit(5)),
  ]);
  return { bookings, funding, ledger, interpreters, actions, notes };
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

function VIEW(D) {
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

async function ACT(act, t) {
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
