// ===== Finance (invoices, self-billing pay runs, Access to Work) =====
async function LOAD() {
  const since = new Date(); since.setMonth(since.getMonth() - 13); const sinceS = since.toISOString().slice(0, 10);
  const [ledger, invoices, runs, statements, funding, people, settings, ready, events, history] = await Promise.all([
    q(sb.from('ledger_entries').select('*').gte('entry_date', sinceS).limit(10000)),
    q(sb.from('invoices').select('*').order('created_at', { ascending: false }).limit(1000)),
    q(sb.from('pay_runs').select('*').order('created_at', { ascending: false }).limit(200)),
    q(sb.from('pay_statements').select('*').limit(3000)),
    q(sb.from('funding_accounts').select('*').order('end_date')),
    q(sb.from('people').select('id,first_name,last_name,email,roles,self_bill_agreed_at,vat_number,rate_card_id,pay_card_id,employment,hourly_rate,organisation_id,contracted_hours_week')),
    q(sb.from('app_settings').select('key, value')),
    sb.rpc('finance_uninvoiced', { p_to: null }).then(r => { if (r.error) throw r.error; return r.data || []; }),
    q(sb.from('payment_events').select('*').gte('received_at', sinceS).order('received_at', { ascending: false }).limit(5000)),
    q(sb.from('settings_history').select('*').order('changed_at', { ascending: false }).limit(40)),
  ]);
  const cfg = Object.fromEntries((settings || []).map(r => [r.key, r.value]));
  const [cards, versions, orgs] = await Promise.all([
    q(sb.from('rate_cards').select('*').order('kind').order('name')),
    q(sb.from('rate_card_versions').select('*').order('effective_from', { ascending: false }).order('created_at', { ascending: false })),
    q(sb.from('organisations').select('id,name,rate_card_id,invoice_email,default_po').order('name')),
  ]);
  const edits = await q(sb.from('invoice_edits').select('invoice_id,at,by_name,reason,before').order('at', { ascending: false }).limit(500));
  // bank details for pay (interpreters, CSWs, note-takers), masked; full numbers are only fetched for the Revolut file
  const bank = await sb.rpc('finance_bank_details_list').then(r => r.error ? null : (r.data || []));
  // award letters (finance only; null = the letter store isn't there)
  // the daily Xero check's last result (null = not available to this account)
  const xero = await sb.rpc('finance_xero_status').then(r => r.error ? null : r.data);
  const letters = await sb.from('award_letters').select('*').order('letter_date', { ascending: false, nullsFirst: false }).order('added_at').then(r => r.error ? null : r.data);
  return { ledger, invoices, runs, statements, funding, people, cfg, ready, events, history, cards, versions, orgs, bank, edits, letters, xero };
}

const FIN = () => S.data.cfg.finance || {};
const money = v => '£' + Number(v || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pname = (D, id) => { const p = D.people.find(x => x.id === id); return p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : '—'; };
const ymd = d => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
const monthStart = m => m + '-01';
const monthEnd = m => { const [y, mo] = m.split('-').map(Number); return ymd(new Date(y, mo, 0)); };
const thisMonth = () => ymd(new Date()).slice(0, 7);
const lastMonth = () => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return ymd(d).slice(0, 7); };
const monthName = m => new Date(m + '-15').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const KIND = { organisation: 'Organisation', atw: 'Access to Work', contract: 'Contract', client: 'Client', prepaid: 'Prepaid' };
function VIEW(D) {
  const tab = S.ui.ftab || 'overview';
  const tabs = [['overview', 'Overview'], ['ready', `Ready to invoice${D.ready.filter(r => r.payer.kind !== 'prepaid').length ? ' (' + new Set(D.ready.filter(r => r.payer.kind !== 'prepaid').map(r => r.payer.key)).size + ')' : ''}`],
    ['invoices', 'Invoices'], ['pay', 'Interpreter pay'], ['atw', 'Access to Work'], ['plans', 'Minutes & plans'], ['adjust', 'Adjustments'], ['prices', 'Timesheet rules'], ['cards', 'Rate cards & pay'], ['exports', 'Exports'], ['settings', 'Settings']];
  const bar = `<div class="seg mainnav" style="margin-bottom:14px;flex-wrap:wrap">${tabs.map(([k, l]) => `<button data-act="ftab" data-t="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const body = { overview: overviewView, ready: readyView, invoices: invoicesView, pay: payView, atw: atwView, plans: plansView, adjust: adjustView, prices: pricesView, cards: cardsView, exports: exportsView, settings: settingsView }[tab](D);
  if (tab === 'cards') setTimeout(() => pcCalc(), 0);
  return bar + body + alPanel(D) + cdPanel(D);
}

// ---------- 1. Overview ----------
function monthFigures(D, m) {
  const a = monthStart(m), z = monthEnd(m), inM = l => l.entry_date >= a && l.entry_date <= z && l.status !== 'void';
  const revenue = D.ledger.filter(l => ['charge', 'adjustment'].includes(l.entry_type) && inM(l)).reduce((s, l) => s + (l.direction === 'credit' ? -1 : 1) * Number(l.amount), 0);
  const cost = D.ledger.filter(l => l.entry_type === 'interpreter_payout' && inM(l)).reduce((s, l) => s + (l.direction === 'debit' ? -1 : 1) * Number(l.amount), 0);
  const invCash = D.invoices.filter(i => i.paid_at && i.paid_at.slice(0, 10) >= a && i.paid_at.slice(0, 10) <= z).reduce((s, i) => s + Number(i.amount_paid || 0), 0);
  const packCash = D.events.filter(e => e.outcome === 'ok' && e.received_at.slice(0, 10) >= a && e.received_at.slice(0, 10) <= z).reduce((s, e) => s + Number(e.amount || 0), 0);
  return { revenue, cost, margin: revenue - cost, pct: revenue ? Math.round(100 * (revenue - cost) / revenue) : null, cash: invCash + packCash };
}
const marginTarget = D => Number((D.cfg.kpi_targets || {}).margin?.target ?? 35);
// the daily Xero check (edge function xero-check), shown at the top of Finance
function xeroPill(D) {
  const x = D.xero; if (!x) return '';
  if (!x.connected) return '<span class="pill off" title="The daily check compares our invoices with Xero. It starts once Xero is connected."><i></i>Xero check not connected</span>';
  if (!x.checked_at) return '<span class="pill warn"><i></i>Xero connected, not checked yet</span>';
  const at = new Date(x.checked_at), tm = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }), day = daysTo(ymd(at)) === 0 ? tm : fdate(ymd(at)) + ' ' + tm;
  if (x.error) return `<span class="pill warn" title="${esc(x.error)}"><i></i>Xero couldn't be read ${day}</span>`;
  return x.differences ? `<span class="pill warn"><i></i>Xero checked ${day}: ${x.differences} to look at</span>` : `<span class="pill"><i></i>Xero matches · checked ${day}</span>`;
}
// the AtW award an invoice draws on (by ATW reference, else the client's AtW award)
const invFunding = (D, i) => D.funding.find(f => f.funding_type === 'atw' && i.atw_reference && f.atw_reference === i.atw_reference) || D.funding.find(f => f.funding_type === 'atw' && f.holder_id && f.holder_id === i.person_id && !['expired'].includes(f.status));
function overviewView(D) {
  const m = S.ui.fmonth || thisMonth(), f = monthFigures(D, m), mt = marginTarget(D);
  const readyRows = D.ready.filter(r => r.payer.kind !== 'prepaid'), readyAmt = readyRows.reduce((s, r) => s + Number(r.amount), 0);
  const readyPayers = new Set(readyRows.map(r => r.payer.key)).size;
  const sum = xs => xs.reduce((s, l) => s + (l.direction === 'debit' ? -1 : 1) * Number(l.amount), 0);
  const owedPay = sum(D.ledger.filter(l => l.entry_type === 'interpreter_payout' && ['pending', 'invoiced'].includes(l.status)));
  const unrun = D.ledger.filter(l => l.entry_type === 'interpreter_payout' && l.status === 'pending' && !l.pay_statement_id), unrunAmt = sum(unrun);
  const payPeople = new Set(unrun.map(l => l.person_id).filter(Boolean)).size;
  const open = D.invoices.filter(i => ['sent', 'part_paid'].includes(i.status));
  const overdue = open.filter(i => i.due_date && daysTo(i.due_date) < 0).sort((a, b) => a.due_date < b.due_date ? -1 : 1);
  const lateAmt = overdue.reduce((s, i) => s + owing(i), 0);
  const drafts = D.invoices.filter(i => i.status === 'draft');
  const atwDrafts = drafts.filter(i => i.payer_kind === 'atw'), atwHeldN = atwDrafts.filter(atwHeld).length, otherDrafts = drafts.filter(i => i.payer_kind !== 'atw');
  const bankNew = (D.bank || []).filter(b => b.updated_at && (Date.now() - new Date(b.updated_at)) < 14 * 864e5).sort((a, b) => a.updated_at < b.updated_at ? 1 : -1);
  const months = Array.from({ length: 6 }, (_, k) => { const d = new Date(m + '-15'); d.setMonth(d.getMonth() - k); return ymd(d).slice(0, 7); });
  const age = [['Not due yet', i => !i.due_date || daysTo(i.due_date) >= 0], ['1–30 days late', i => daysTo(i.due_date) < 0 && daysTo(i.due_date) >= -30], ['31–60 days late', i => daysTo(i.due_date) < -30 && daysTo(i.due_date) >= -60], ['Over 60 days late', i => daysTo(i.due_date) < -60]];
  const todo = (hot, a, d, btn) => `<div class="todo ${hot ? 'hot' : ''}"><div class="t"><div class="a">${a}</div><div class="d">${d}</div></div>${btn}</div>`;
  const go = (t, l, mag) => `<button class="${mag ? 'mag' : 'sec'}" data-act="ftab" data-t="${t}">${l}</button>`;
  const todos = [
    ...bankNew.map(b => todo(true, `${esc(pname(D, b.person_id))}'s bank details changed ${daysTo(b.updated_at.slice(0, 10)) === 0 ? 'today' : fdate(b.updated_at.slice(0, 10))}`,
      `Changed by ${esc(b.updated_by_name || 'them')}. Make sure the change is genuine before the next pay run. They were emailed to confirm it.`, go('pay', 'Check change', true))),
    atwHeldN ? todo(true, `${atwHeldN} Access to Work invoice${atwHeldN === 1 ? ' needs' : 's need'} fixing before ${atwHeldN === 1 ? 'it' : 'they'} can go`, 'The checks found a problem, such as a missing reference or an award that has run out.', go('atw', 'See what to fix', true)) : '',
    atwDrafts.length - atwHeldN ? todo(false, `${atwDrafts.length - atwHeldN} Access to Work invoice${atwDrafts.length - atwHeldN === 1 ? ' is' : 's are'} ready to send`, `${money(atwDrafts.filter(i => !atwHeld(i)).reduce((s, i) => s + Number(i.total), 0))} · checked against each award`, go('atw', 'Review and send', true)) : '',
    readyAmt ? todo(false, `${money(readyAmt)} of approved work to invoice`, `${readyPayers} payer${readyPayers === 1 ? '' : 's'} · approved sessions not on an invoice yet`, go('ready', 'Create invoices')) : '',
    otherDrafts.length ? todo(false, `${otherDrafts.length} draft invoice${otherDrafts.length === 1 ? '' : 's'} not sent`, money(otherDrafts.reduce((s, i) => s + Number(i.total), 0)), go('invoices', 'Look and send')) : '',
    overdue.length ? todo(false, `${overdue.length} invoice${overdue.length === 1 ? ' is' : 's are'} overdue`, `${money(lateAmt)} · oldest is ${esc(overdue[0].payer_name || '')}, ${-daysTo(overdue[0].due_date)} days late`, go('invoices', 'See invoices')) : '',
    unrunAmt ? todo(false, `${money(unrunAmt)} of approved pay isn't in a pay run yet`, `${payPeople ? payPeople + ' ' + (payPeople === 1 ? 'person' : 'people') + ' · ' : ''}make the pay run, then the Revolut file`, go('pay', 'Open pay')) : '',
  ].filter(Boolean);
  const atwRows = atwDrafts.slice().sort((a, b) => Number(atwHeld(b)) - Number(atwHeld(a)));
  const fleft = i => { const fa = invFunding(D, i); if (!fa || fa.amount_remaining == null) return '<span class="muted">–</span>'; const v = fundAvail(fa), low = v < 0 || fundAlert(fa);
    return `<span style="${low ? 'color:#C8006D;font-weight:700' : ''}">${gbp(Number(fa.amount_remaining).toFixed(2))}${low ? ' · ' + (v < 0 ? 'overbooked' : fundAlert(fa) === 'ending' ? 'ends ' + fdatey(fa.end_date) : 'nearly out') : ''}</span>${Number(fa.amount_reserved || 0) ? `<div class="muted small">${gbp(v.toFixed(2))} after booked sessions</div>` : ''}`; };
  return `<div class="row" style="justify-content:space-between;align-items:flex-end"><div><div class="muted small" style="font-weight:600">${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}</div><h1 style="margin:0">Finance</h1></div>
    <div class="row" style="gap:10px">${xeroPill(D)}<label class="small">Month <input type="month" value="${m}" data-change="fmonth"></label><button class="mag" data-act="ied-open">+ New invoice</button></div></div>
  <div class="tiles" style="margin-top:16px">
    ${tile('Ready to invoice', money(readyAmt), readyAmt ? readyPayers + ' payer' + (readyPayers === 1 ? '' : 's') : 'nothing waiting')}
    ${tile('Owed to us', money(open.reduce((s, i) => s + owing(i), 0)), overdue.length ? money(lateAmt) + ' overdue' : 'none overdue', overdue.length ? 'a' : 'g')}
    ${tile('Owed to interpreters', money(owedPay), 'approved, not yet paid')}
    ${tile('Margin, ' + monthName(m), f.pct == null ? '–' : f.pct + '%', f.pct == null ? 'no approved work yet' : (f.pct >= mt ? 'above' : 'below') + ' ' + mt + '% target', f.pct == null ? '' : f.pct >= mt ? 'g' : 'a')}
  </div>
  <div class="card"><h2>Do these first</h2>${todos.length ? todos.join('') : '<div class="empty">Nothing waiting. Everything is up to date.</div>'}</div>
  ${atwRows.length ? `<div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Access to Work invoices to send</h2><span class="muted small">Funding left already takes off the sessions on each invoice</span></div>
    <table style="margin-top:8px"><tr><th>Client</th><th>ATW reference</th><th>Sessions</th><th>Amount</th><th>Funding left</th><th>Check</th><th></th></tr>
    ${atwRows.slice(0, 6).map(i => `<tr><td><b>${esc(i.payer_name)}</b></td><td>${esc(i.atw_reference || '–')}</td><td class="small">${fdatey(i.period_start)} – ${fdatey(i.period_end)}</td><td><b>${money(i.total)}</b></td><td>${fleft(i)}</td>
      <td>${atwHeld(i) ? '<span class="b r">Needs fixing</span>' : '<span class="b g">Ready</span>'}</td><td style="text-align:right"><button class="sm sec" data-act="ftab" data-t="atw">Open</button></td></tr>`).join('')}</table>
    ${atwRows.length > 6 ? `<p class="muted small">+ ${atwRows.length - 6} more on the <a href="#" data-act="ftab" data-t="atw">Access to Work</a> tab.</p>` : ''}</div>` : ''}
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>Last 6 months</h2><table><tr><th>Month</th><th>Revenue</th><th>Costs</th><th>Margin</th><th>Cash in</th></tr>
      ${months.map(k => { const x = monthFigures(D, k); return `<tr><td><b>${monthName(k)}</b></td><td>${money(x.revenue)}</td><td>${money(x.cost)}</td><td>${money(x.margin)}${x.pct == null ? '' : ` <span class="small" style="${x.pct < mt ? 'color:#C8006D;font-weight:700' : 'color:#5a6b86'}">${x.pct}%</span>`}</td><td>${money(x.cash)}</td></tr>`; }).join('')}</table>
      <p class="muted small">Revenue and costs are counted on the session date, once the timesheet is approved. Cash in is invoices paid and minutes bought.</p></div>
    <div class="card"><h2>Who owes us</h2><table>${age.map(([l, fn]) => { const xs = open.filter(fn); return `<tr><td>${l}</td><td>${xs.length} invoice${xs.length === 1 ? '' : 's'}</td><td><b>${money(xs.reduce((s, i) => s + owing(i), 0))}</b></td></tr>`; }).join('')}</table>
      ${overdue.length ? `<h3 style="margin:14px 0 6px">Chase list</h3><table>${overdue.slice(0, 10).map(i => `<tr><td><b>${esc(i.payer_name)}</b><div class="muted small">${esc(i.invoice_number ? 'INV ' + i.invoice_number : '')} · ${esc(i.payer_email || '')}</div></td><td>${money(owing(i))}</td><td>${invBadge(i)}</td></tr>`).join('')}</table>` : ''}
      <p class="muted small">The CRM sends automatic reminders before and after the due date. Card payments update here by themselves; bank transfers need <b>Mark paid</b> on the Invoices tab.</p></div>
  </div>`;
}

// ---------- 2. Ready to invoice ----------
function readyGroups(D) {
  const to = S.ui.rto || monthEnd(lastMonth());
  const g = {};
  for (const r of D.ready) {
    if (r.date > to) continue;
    const k = r.payer.key; (g[k] = g[k] || { payer: r.payer, rows: [], total: 0 }).rows.push(r); g[k].total += Number(r.amount);
  }
  return { to, groups: Object.values(g).sort((a, b) => a.payer.kind === 'prepaid' ? 1 : b.payer.kind === 'prepaid' ? -1 : String(a.payer.name).localeCompare(b.payer.name)) };
}
function readyView(D) {
  const { to, groups } = readyGroups(D), bill = groups.filter(x => x.payer.kind !== 'prepaid'), pre = groups.find(x => x.payer.kind === 'prepaid');
  S.ui.rsel = S.ui.rsel || {};
  const byHand = Object.fromEntries(bill.map(x => [x.payer.key, handDates(D, x.payer.key)]));
  const vat = Number(FIN().vat_rate || 0);
  return `<h1>Ready to invoice</h1>
  <div class="card"><div class="row" style="justify-content:space-between;align-items:flex-end">
    <div class="muted small">Approved sessions not yet invoiced, grouped by who pays. One invoice per payer, normally monthly.</div>
    <label class="small">Sessions up to <input type="date" value="${to}" data-change="rto"></label></div>
  ${bill.length ? `<table style="margin-top:10px"><tr><th></th><th>Who pays</th><th>Sessions</th><th>Net</th><th>With VAT</th><th>Send to</th></tr>
    ${bill.map(x => { const k = x.payer.key, on = S.ui.rsel[k] !== false; return `<tr><td><input type="checkbox" data-change="rsel" data-k="${esc(k)}" ${on ? 'checked' : ''}></td>
      <td><b>${esc(x.payer.name)}</b><div class="muted small">${KIND[x.payer.kind]}${x.payer.ref ? ' · ATW ' + esc(x.payer.ref) : ''}${x.payer.po ? ' · PO ' + esc(x.payer.po) : ''}</div></td>
      <td>${x.rows.length}<div class="muted small">${fdatey(x.rows[0].date)} – ${fdatey(x.rows[x.rows.length - 1].date)}</div></td>
      <td>${money(x.total)}</td><td>${money(x.total * (1 + vat / 100))}</td>
      <td class="small">${x.payer.email ? esc(x.payer.email) : '<span class="b r">No email</span>'}</td></tr>`; }).join('')}</table>
    <div class="row" style="margin-top:12px"><button data-act="inv-create">Create invoices</button>
      <span class="muted small">Creates draft invoices in the CRM (they flow into Xero). You can check them before sending.</span></div>`
    : '<div class="empty">Nothing waiting to be invoiced up to this date.</div>'}
  ${pre ? `<p class="muted small" style="margin-top:12px">${pre.rows.length} session${pre.rows.length === 1 ? '' : 's'} (${money(pre.total)}) used prepaid minutes or a Home plan, so they don't need an invoice.</p>` : ''}
  </div>
  ${bill.length ? `<div class="card" style="margin-top:16px"><h2>Sessions</h2><table><tr><th>Date</th><th>Who pays</th><th>Session</th><th>Amount</th></tr>
    ${bill.flatMap(x => x.rows.map(r => `<tr><td>${fdatey(r.date)}</td><td class="small">${esc(x.payer.name)}</td><td class="small">${esc(r.reference || '')} · ${esc(svc(r.service))}${r.start_time ? ' · ' + esc(r.start_time) : ''} · ${hmin(r.minutes)}${r.deaf_person ? ' · ' + esc(r.deaf_person) : ''}${byHand[x.payer.key].has(r.date) ? '<div style="color:#8a5a00">Check: there\'s a line typed by hand for this payer on this date, so this could be billed twice.</div>' : ''}</td><td>${money(r.amount)}</td></tr>`)).join('')}</table></div>` : ''}`;
}

// ---------- Invoices ----------
function invoicesView(D) {
  if (S.ui.ied) return invoiceEditor(D);
  const f = S.ui.ifilter || 'open';
  const list = D.invoices.filter(i => f === 'all' ? true : f === 'open' ? ['draft', 'sent', 'part_paid'].includes(i.status) : i.status === f);
  return `<div class="row" style="justify-content:space-between"><h1 style="margin:0">Invoices</h1>
    <div class="row"><select data-change="ifilter">${[['open', 'Open'], ['draft', 'Draft'], ['sent', 'Sent'], ['paid', 'Paid'], ['void', 'Void'], ['all', 'All']].map(([k, l]) => `<option value="${k}" ${f === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button class="sm" data-act="ied-new">+ New invoice</button><button class="sm sec" data-act="inv-refresh">Check CRM for payments</button><button class="sm sec" data-act="inv-csv">Export CSV</button></div></div>
  <div class="card" style="margin-top:12px">${list.length ? `<table><tr><th>Invoice</th><th>Who pays</th><th>Period</th><th>Total</th><th>Paid</th><th>Status</th><th></th></tr>
    ${list.map(i => `<tr><td><b>${esc(i.invoice_number ? 'INV ' + i.invoice_number : 'Draft')}</b><div class="muted small">${fdatey(i.issue_date)}${i.due_date ? ' · due ' + fdatey(i.due_date) : ''}</div>${i.hand_made ? '<span class="b bl">Made by hand</span>' : i.edited_at ? '<span class="b">Lines changed</span>' : ''}</td>
      <td>${esc(i.payer_name)}<div class="muted small">${KIND[i.payer_kind] || ''} · ${esc(i.payer_email || 'no email')}</div></td>
      <td class="small">${fdatey(i.period_start)} – ${fdatey(i.period_end)}<div class="muted">${lineCount(i)}</div>${i.status === 'draft' ? handClash(D, i).map(x => `<div style="color:#8a5a00;max-width:220px">${esc(x)}</div>`).join('') : ''}</td>
      <td style="white-space:nowrap">${money(i.total)}${Number(i.vat) ? `<div class="muted small">incl. VAT ${money(i.vat)}</div>` : ''}</td><td style="white-space:nowrap">${money(i.amount_paid)}</td>
      <td>${invBadge(i)}${i.crm_error ? `<div class="small" style="color:#9b1f1f;max-width:220px">CRM: ${esc(i.crm_error.slice(0, 140))}</div>` : !i.crm_invoice_id && i.status !== 'void' ? '<div class="muted small">Not in CRM yet</div>' : i.crm_stale ? '<div class="small" style="color:#8a5a00">CRM copy needs updating</div>' : ''}</td>
      <td style="white-space:nowrap;text-align:right">
        ${i.status === 'void' ? '' : !i.crm_invoice_id ? `<button class="sm" data-act="inv-push" data-id="${i.id}">Put in CRM</button>` : ''}
        ${atwHeld(i) ? `<button class="sm sec" data-act="ftab" data-t="atw">Needs fixing</button>` : i.crm_invoice_id && i.status === 'draft' ? `<button class="sm" data-act="inv-send" data-id="${i.id}">Send</button>` : ''}
        ${canEdit(i) ? `<button class="sm sec" data-act="ied-open" data-id="${i.id}">Edit</button>` : ''}
        ${i.crm_invoice_id && ['draft', 'sent', 'part_paid'].includes(i.status) ? `<button class="sm sec" data-act="inv-paid" data-id="${i.id}">Mark paid</button>` : ''}
        ${['draft', 'sent'].includes(i.status) ? `<button class="sm sec" data-act="inv-void" data-id="${i.id}">Void</button>` : ''}
        <button class="sm ghost" data-act="inv-view" data-id="${i.id}">Lines</button></td></tr>
      ${S.ui.ivopen === i.id ? `<tr><td colspan="7" style="background:#f6f8fc"><table>${(i.lines || []).map(l => `<tr><td class="small">${l.date ? fdatey(l.date) : ''}</td><td class="small">${l.text ? lineText(l) + (l.hand ? ' <span class="muted">(typed by hand)</span>' : ` <span class="muted">(changed, was ${money(l.was)}${l.reference ? ' · ' + esc(l.reference) : ''})</span>`)
        : `${l.worker ? esc(l.worker) + ' · ' : ''}${[l.reference && esc(l.reference), l.service && esc(svc(l.service)), l.start_time && esc(l.start_time), l.minutes && hmin(l.minutes), l.deaf_person && esc(l.deaf_person)].filter(Boolean).join(' · ')}`}</td><td class="small">${money(l.amount)}</td></tr>`).join('')}</table>
        ${D.edits.filter(e => e.invoice_id === i.id).map(e => `<div class="muted small">${e.before ? 'Changed' : 'Created'} by ${esc(e.by_name || 'someone')} on ${new Date(e.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${e.reason ? ': ' + esc(e.reason) : ''}</div>`).join('')}</td></tr>` : ''}`).join('')}</table>`
    : '<div class="empty">No invoices here.</div>'}
  <p class="muted small">Invoices are created in the CRM and flow into Xero. Card payments through the invoice link update automatically (checked hourly). For bank transfers, use <b>Mark paid</b> here so the CRM, Xero and this page all agree. Never mark it paid only in Xero: that doesn't flow back.</p></div>`;
}

// ---------- New invoice / change a draft (public.save_invoice) ----------
// S.ui.ied is the invoice being worked on. Typing goes straight into it, so a redraw never loses anything.
const lineCount = i => { const n = (i.lines || []).length, w = (i.lines || []).some(l => !l.ledger_id) ? 'line' : 'session'; return `${n} ${w}${n === 1 ? '' : 's'}`; };
const canEdit = i => i.status === 'draft' && (i.lines || []).every(l => l.ledger_id || l.hand); // one built by hand in the CRM is changed there
// Sessions on this draft that may already be billed on a line typed by hand for the same payer
function handClash(D, i) {
  const out = [];
  for (const o of D.invoices) if (o.id !== i.id && o.payer_key === i.payer_key && o.status !== 'void') {
    const ds = [...new Set((o.lines || []).filter(l => !l.ledger_id && l.date && (i.lines || []).some(x => x.ledger_id && x.date === l.date)).map(l => l.date))];
    if (ds.length) out.push(`Check: ${o.invoice_number ? 'INV ' + o.invoice_number : 'another draft'} has a line typed by hand for ${ds.map(fdate).join(', ')} too.`);
  }
  return out;
}
const handDates = (D, key) => new Set(D.invoices.filter(o => o.payer_key === key && o.status !== 'void').flatMap(o => (o.lines || []).filter(l => !l.ledger_id && l.date).map(l => l.date)));
const ROLE_TXT = { interpreter: 'BSL interpreter', csw: 'Communication support worker', note_taker: 'Electronic note-taker' };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
// A session's own line as text, quantity and price, before anyone changed it (the ledger has the original amount and minutes)
function sessionAs(D, l, kind) {
  const led = D.ledger.find(x => x.id === l.ledger_id), mins = Number(led ? led.minutes : l.minutes) || 0;
  const amount = l.was != null ? Number(l.was) : Number(l.amount), h = r2(mins / 60), rate = h ? r2(amount / h) : 0;
  const text = l.adjustment ? 'Adjustment: ' + String(l.description || '').replace(/^(Extra charge|Credit): /, '') : (l.late_cancel && kind !== 'atw' ? 'Late cancellation' : ROLE_TXT[l.support_type] || 'BSL interpreter') + (l.worker ? ' – ' + l.worker : '');
  return h && rate > 0 && Math.abs(r2(h * rate) - amount) < 0.005 ? { text, qty: h, price: rate, unit: 'hours' } : { text, qty: 1, price: amount, unit: 'each' };
}
const iedAmt = l => l.added ? Number(l.amount) : r2(Number(l.qty) * Number(l.price));
const iedNew = (date = '') => ({ hand: true, date, text: '', qty: 1, price: '', unit: 'hours' });
const iedChanged = l => !!l.ledger_id && !l.added && ['text', 'qty', 'price', 'unit'].some(k => String(l[k]) !== String(l.orig[k]));
function iedPayer(D, v) { // what's known about the payer picked in the list
  const [t, id] = String(v || '').split(/:(.+)/);
  if (t === 'org') { const o = D.orgs.find(x => x.id === id) || {}; return { key: v, kind: 'organisation', name: o.name, email: o.invoice_email, po: o.default_po }; }
  if (t === 'fund') { const f = D.funding.find(x => x.id === id) || {}, p = D.people.find(x => x.id === f.holder_id) || {}; return { key: v, kind: f.funding_type === 'atw' ? 'atw' : 'contract', name: f.funding_type === 'atw' ? f.holder_name || pname(D, f.holder_id) : f.payer_organisation || f.holder_name, email: f.invoice_email || p.email, po: f.po_number, f }; }
  if (t === 'person') { const p = D.people.find(x => x.id === id) || {}; return { key: v, kind: 'client', name: pname(D, id), email: p.email }; }
  return null;
}
function awardRates(D, f) { // same sums as public.save_invoice
  const card = f.rate_card_id || (D.cards.find(c => c.kind === 'customer' && c.status === 'active' && (c.default_for || []).includes('atw')) || {}).id;
  const pr = ((D.versions || []).find(v => v.card_id === card) || {}).prices || {}, base = Number(f.hourly_rate ?? ((pr.lines || {})['interpreter.onsite'] || {}).hourly) || 0;
  return { base, ooh: Number(f.out_of_hours_rate ?? r2(base * (1 + Number(pr.out_of_hours_pct || 0) / 100))) };
}
function iedOpen(D, i) {
  if (!i) { const due = new Date(); due.setDate(due.getDate() + Number(FIN().payment_terms_days || 30)); S.ui.ied = { payer: '', email: '', po: '', notes: '', issue: todayS(), due: ymd(due), reason: '', lines: [iedNew()] }; return; }
  S.ui.ied = { id: i.id, inv: i, payer: i.payer_key, email: i.payer_email || '', po: i.po_number || '', notes: i.notes || '', issue: i.issue_date || todayS(), due: i.due_date || '', reason: '', seen: i.edited_at,
    lines: (i.lines || []).map(l => { if (l.hand) return { hand: true, date: l.date || '', text: l.text, qty: l.qty, price: l.price, unit: l.unit };
      const orig = sessionAs(D, l, i.payer_kind); return { ledger_id: l.ledger_id, date: l.date, time: l.ts_start || l.start_time, reference: l.reference, orig, ...orig, ...(l.edited ? { text: l.text, qty: l.qty, price: l.price, unit: l.unit } : {}) }; }) };
  S.ui.ied.first = S.ui.ied.lines.map(l => ({ ...l })); // as it was when opened
}
// By date, then start time. A typed line stays under the session it follows if they're on the same day (a split), else it goes after that day's sessions. Undated lines go last.
function iedSort(lines) {
  let prev = null;
  const keyed = lines.map((l, n) => {
    const m = String(l.time || '').match(/^(\d{1,2}):(\d{2})/);
    const time = m ? m[1].padStart(2, '0') + m[2] : prev && prev.l.date === l.date ? prev.time : '99';
    return prev = { l, n, date: l.date || '9999', time };
  });
  return keyed.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.n - b.n).map(x => x.l);
}
// What save_invoice is sent for each line
const iedPayload = lines => lines.map(l => l.ledger_id ? (iedChanged(l) ? { ledger_id: l.ledger_id, edited: true, text: l.text, qty: l.qty, price: l.price, unit: l.unit } : { ledger_id: l.ledger_id }) : { date: l.date || null, text: l.text, qty: l.qty, price: l.price, unit: l.unit });
function iedTotals() {
  const E = S.ui.ied, sub = r2(E.lines.reduce((s, l) => s + iedAmt(l), 0)), vat = r2(sub * Number(FIN().vat_rate || 0) / 100);
  return { sub, vat, total: r2(sub + vat) };
}
function iedPreview(D) {
  const E = S.ui.ied, P = E.inv || iedPayer(D, E.payer) || {}, T = iedTotals();
  const i = { invoice_number: (E.inv && E.inv.invoice_number) || '(draft)', issue_date: E.issue, due_date: E.due, payer_name: P.payer_name || P.name, po_number: E.po, atw_reference: P.atw_reference || (P.f || {}).atw_reference, notes: E.notes, subtotal: T.sub, vat: T.vat, total: T.total, status: 'draft',
    lines: E.lines.map(l => l.added || (l.ledger_id && !iedChanged(l)) ? { date: l.date, text: l.text, qty: l.qty, price: l.price, unit: l.unit, amount: iedAmt(l) } : { ...l, amount: iedAmt(l) }) };
  printDoc('Invoice preview', invoiceDoc(i, { bank_details: FIN().bank_details }).replace(/<p class="muted"[^>]*>This is a copy for your records[^<]*<\/p>/, '<p class="muted">Preview. The invoice the client gets is the CRM\'s version, with the same lines and total.</p>'));
}
function invoiceEditor(D) {
  const E = S.ui.ied, P = E.inv ? { ...(iedPayer(D, E.payer) || {}), name: E.inv.payer_name, kind: E.inv.payer_kind } : iedPayer(D, E.payer), T = iedTotals();
  const atw = P && P.kind === 'atw', f = atw && (P.f || D.funding.find(x => x.id === (E.inv || {}).funding_id)), rates = f ? awardRates(D, f) : null, ownInv = !E.inv || E.inv.hand_made;
  const waiting = P ? D.ready.filter(r => r.payer.key === E.payer && !E.lines.some(l => l.ledger_id === r.id)) : [];
  const opt = (v, l) => `<option value="${esc(v)}" ${E.payer === v ? 'selected' : ''}>${esc(l)}</option>`, by = (a, b) => a[1].localeCompare(b[1]);
  const group = (l, xs) => xs.length ? `<optgroup label="${l}">${xs.sort(by).map(x => opt(...x)).join('')}</optgroup>` : '';
  const funds = D.funding.filter(x => !x.organisation_id && ['atw', 'employer_contract', 'public_contract'].includes(x.funding_type));
  const nm = x => (x.funding_type === 'atw' ? x.holder_name || pname(D, x.holder_id) : x.payer_organisation || x.holder_name) || x.reference;
  const row = (l, n) => { const chg = iedChanged(l);
    return `<tr data-ied="${n}"><td>${l.ledger_id ? `<b class="small">${fdatey(l.date)}</b><div class="muted small">${esc(l.reference || '')}</div>` : `<input type="date" data-if="date" value="${esc(l.date)}" style="width:145px">`}</td>
      <td style="min-width:260px;width:100%">${l.added ? `<span class="small">${esc(l.text)}</span><div class="muted small">Session added. Save first if you need to change it.</div>` : `<input data-if="text" value="${esc(l.text)}" maxlength="200" placeholder="e.g. BSL interpreter – Sam Reid" style="width:100%">`}
        ${l.ledger_id && !l.added ? `<div class="small ied-chg" style="color:#8a5a00;${chg ? '' : 'display:none'}">Changed. The session's own price is ${money(iedAmt(l.orig))}. <button class="sm ghost" data-act="ied-undo" data-n="${n}">Undo</button></div>` : ''}</td>
      ${l.added ? '<td></td><td></td><td></td>' : `<td><input type="number" data-if="qty" min="0" step="0.25" value="${esc(l.qty)}" style="width:80px"></td>
      <td><select data-if="unit"><option value="hours" ${l.unit === 'hours' ? 'selected' : ''}>hours</option><option value="each" ${l.unit === 'each' ? 'selected' : ''}>items</option></select></td>
      <td><input type="number" data-if="price" step="0.01" value="${esc(l.price)}" style="width:95px"></td>`}
      <td style="white-space:nowrap;text-align:right;padding-top:18px"><b class="ied-amt">${money(iedAmt(l))}</b></td>
      <td style="white-space:nowrap;text-align:right;padding-top:13px">${l.added ? '' : `<button class="sm ghost" data-act="ied-split" data-n="${n}" title="${l.ledger_id ? 'Bill part of this at another rate, such as out of hours' : 'Add another line like this one'}">${l.ledger_id ? 'Split' : 'Copy'}</button> `}<button class="sm ghost" data-act="ied-del" data-n="${n}" aria-label="Remove line ${n + 1}">✕</button></td></tr>`; };
  return `<div class="row" style="justify-content:space-between"><h1 style="margin:0">${E.id ? `Change ${esc(E.inv.invoice_number ? 'INV ' + E.inv.invoice_number : 'draft invoice')}` : 'New invoice'}</h1><button class="sm sec" data-act="ied-close">Close without saving</button></div>
  <div class="card" style="margin-top:12px"><div class="grid g3">
    <label class="small">Who pays<br>${E.id ? `<b style="font-size:14px">${esc(P.name)}</b> <span class="muted">${KIND[P.kind] || ''}</span>` : `<select data-change="ied-payer" style="width:100%"><option value="">Choose…</option>
      ${group('Organisations', D.orgs.map(o => ['org:' + o.id, o.name]))}
      ${group('Access to Work awards', funds.filter(x => x.funding_type === 'atw').map(x => ['fund:' + x.id, nm(x) + (x.atw_reference ? ' · ' + x.atw_reference : '')]))}
      ${group('Contracts', funds.filter(x => x.funding_type !== 'atw').map(x => ['fund:' + x.id, nm(x)]))}
      ${group('Private clients', D.people.filter(p => (p.roles || []).includes('client')).map(p => ['person:' + p.id, pname(D, p.id)]))}</select>`}
      ${rates ? `<div class="muted" style="margin-top:4px">Award rate ${money(rates.base)} an hour, ${money(rates.ooh)} out of hours. ${money(f.amount_remaining)} left.</div>` : ''}</label>
    <label class="small">Send to (email)<br><input data-ih="email" type="email" value="${esc(E.email)}" style="width:100%"></label>
    <label class="small">PO number <span class="muted">(optional)</span><br><input data-ih="po" value="${esc(E.po)}" style="width:100%"></label>
    <label class="small">Invoice date<br><input data-ih="issue" type="date" value="${esc(E.issue)}"></label>
    <label class="small">Due date<br><input data-ih="due" type="date" value="${esc(E.due)}"></label>
    <label class="small">Note on the invoice <span class="muted">(optional)</span><br><input data-ih="notes" value="${esc(E.notes)}" maxlength="500" style="width:100%"></label></div></div>
  ${waiting.length ? `<div class="card" style="margin-top:16px"><h2>Sessions waiting to be invoiced</h2><p class="muted small" style="margin-top:0">These are already in the system for ${esc(P.name)}. Add them from here instead of typing them, so they can't be billed twice.</p>
    <table>${waiting.map(r => `<tr><td class="small">${fdatey(r.date)}</td><td class="small">${esc(r.reference || '')} · ${esc(svc(r.service))}${r.start_time ? ' · ' + esc(String(r.start_time).slice(0, 5)) : ''} · ${hmin(r.minutes)}${r.deaf_person ? ' · ' + esc(r.deaf_person) : ''}</td><td class="small">${money(r.amount)}</td><td style="text-align:right"><button class="sm sec" data-act="ied-add-session" data-id="${r.id}">Add</button></td></tr>`).join('')}</table></div>` : ''}
  <div class="card" style="margin-top:16px"><h2>Lines</h2>
    ${ownInv ? '' : '<p class="muted small" style="margin-top:0">Changes here only change what\'s billed. If a session\'s times were wrong, correct them on the Bookings dashboard instead (void this invoice first), so the hours and the interpreter\'s pay are right too.</p>'}
    <table><tr><th>Date</th><th>What it's for</th><th>How many</th><th></th><th>Price £</th><th style="text-align:right">Amount</th><th></th></tr>${E.lines.map(row).join('')}</table>
    <div class="row" style="justify-content:space-between;align-items:flex-start"><div class="row" style="gap:8px"><button class="sm sec" data-act="ied-add">+ Add line</button>${E.lines.length > 1 ? '<button class="sm ghost" data-act="ied-sort">Sort by date</button>' : ''}<button class="sm ghost" data-act="ied-paste-open">Paste from a spreadsheet</button></div>
      <div style="text-align:right" id="ied-tot">${iedTotHtml(T)}</div></div>
    ${E.paste != null ? `<div class="msg"><b>Paste from a spreadsheet</b><div class="small">Copy these columns in this order: date, what it's for, how many, price. Leave out "how many" if it's always 1. Put "hours" after the price if the number is hours.</div>
      <textarea id="ied-paste" rows="5" style="margin-top:8px" placeholder="01/12/2026	Education Week 1 – Sam Reid	1	320.00">${esc(E.paste)}</textarea><div class="row" style="gap:8px;margin-top:8px"><button class="sm" data-act="ied-paste-go">Add these lines</button><button class="sm sec" data-act="ied-paste-close">Cancel</button></div></div>` : ''}
  </div>
  ${E.warnings ? `<div class="card" id="ied-warn" style="margin-top:16px;border-color:#e8a317"><h2>Check before saving</h2><ul class="small" style="margin:0 0 0 18px;padding:0;line-height:1.6">${E.warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul>
    <div class="row" style="margin-top:12px"><button data-act="ied-save" data-confirm="1">It's right, save it anyway</button><span class="muted small">Or change the lines above and save again. We keep a note of who saved it.</span></div></div>` : ''}
  <div class="card" style="margin-top:16px">${ownInv ? '' : `<label class="small">Why are you changing it? <span class="muted">(kept with the invoice, not shown to the client)</span><br><input data-ih="reason" value="${esc(E.reason)}" style="width:100%" placeholder="e.g. 5pm to 6pm is out of hours on the award letter"></label>`}
    <div class="row" style="${ownInv ? '' : 'margin-top:12px'}"><button data-act="ied-save">Save draft</button><button class="sec" data-act="ied-preview">Preview</button><span class="muted small">Saves it here and as a draft in the CRM. Nothing goes to the client, or to Xero, until you press Send on the Invoices list.</span></div></div>`;
}
const iedTotHtml = T => `${T.vat ? `<div class="small muted">Net ${money(T.sub)} · VAT ${money(T.vat)}</div>` : ''}<div style="font-size:20px;font-weight:800">${money(T.total)}</div>`;
// "01/12/2026 <tab> text <tab> qty <tab> price [<tab> hours]"
function iedParse(text) {
  const out = [], bad = [];
  text.split(/\r?\n/).forEach((r, k) => {
    if (!r.trim()) return;
    const c = r.split('\t').map(x => x.trim()), m = c[0].match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2}|\d{4})$/), iso = /^\d{4}-\d{2}-\d{2}$/.test(c[0]), n = x => /^-?£?\s*[\d,]+(\.\d+)?$/.test(x || '') ? Number(x.replace(/[£,\s]/g, '')) : NaN;
    let date = iso ? c[0] : m ? `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null;
    if (date) { const d = new Date(date + 'T12:00:00Z'); if (isNaN(d) || d.toISOString().slice(0, 10) !== date) date = null; }
    if (k === 0 && !date && isNaN(n(c[2]))) return; // the heading row
    const unit = /^h(ou)?rs?$/i.test(c[c.length - 1]) ? 'hours' : 'each'; if (unit === 'hours') c.pop();
    while (c.length > 3 && c[c.length - 1] === '') c.pop();
    const price = n(c[c.length - 1]), qty = c.length > 3 ? n(c[2]) : 1;
    if (!date || !c[1] || c.length < 3 || c.length > 4 || isNaN(price) || !(qty > 0)) bad.push(k + 1); else out.push({ hand: true, date, text: c[1].slice(0, 200), qty, price, unit });
  });
  return { out, bad };
}
function iedInput(e) {
  const E = S.ui.ied, t = e.target; if (!E) return;
  if (t.id === 'ied-paste') { E.paste = t.value; return; }
  if (t.dataset.ih) { E[t.dataset.ih] = t.value; return; }
  if (!t.dataset.if) return;
  const tr = t.closest('[data-ied]'), l = E.lines[Number(tr.dataset.ied)]; if (!l) return;
  l[t.dataset.if] = t.value; iedStale();
  tr.querySelector('.ied-amt').textContent = money(iedAmt(l));
  const c = tr.querySelector('.ied-chg'); if (c) c.style.display = iedChanged(l) ? '' : 'none';
  root.querySelector('#ied-tot').innerHTML = iedTotHtml(iedTotals());
}
// The lines changed after a warning: it has to be checked again, not saved anyway
function iedStale() { const E = S.ui.ied; if (!E || !E.warnings) return; E.warnings = null; root.querySelector('#ied-warn')?.remove(); }
async function iedAct(act, t, D) {
  const E = S.ui.ied, n = Number(t.dataset.n);
  if (['ied-add', 'ied-del', 'ied-undo', 'ied-split', 'ied-add-session', 'ied-paste-go'].includes(act)) iedStale();
  if (act === 'ied-new') { iedOpen(D); root.scrollTop = 0; return draw(); }
  if (act === 'ied-open') { iedOpen(D, D.invoices.find(x => x.id === t.dataset.id)); S.ui.ftab = 'invoices'; root.scrollTop = 0; return draw(); }
  if (!E) return;
  if (act === 'ied-close') { if (!confirm('Close without saving? Anything you\'ve changed here is lost.')) return; S.ui.ied = null; return draw(); }
  if (act === 'ied-payer') { const P = iedPayer(D, t.value); E.lines = E.lines.filter(l => !l.ledger_id); if (!E.lines.length) E.lines.push(iedNew()); Object.assign(E, { payer: t.value, email: (P && P.email) || '', po: (P && P.po) || '', warnings: null });
    const R = P && P.kind === 'atw' ? awardRates(D, P.f) : null; if (R) E.lines.forEach(l => { if (l.price === '') l.price = R.base; }); return draw(); }
  if (act === 'ied-add') { const last = E.lines[E.lines.length - 1], P = iedPayer(D, E.payer), R = P && P.kind === 'atw' && P.f ? awardRates(D, P.f) : null, x = iedNew(); if (last && last.hand) x.unit = last.unit; if (R) x.price = R.base; E.lines.push(x); draw(); return root.querySelector(`[data-ied="${E.lines.length - 1}"] input`)?.focus(); }
  if (act === 'ied-del') { E.lines.splice(n, 1); return draw(); }
  if (act === 'ied-sort') { const now = iedSort(E.lines), moved = now.some((l, k) => l !== E.lines[k]); E.lines = now; draw(); return flash(moved ? 'Lines sorted by date. Save the draft to keep the order.' : 'The lines are already in date order.'); }
  if (act === 'ied-undo') { Object.assign(E.lines[n], E.lines[n].orig); return draw(); }
  if (act === 'ied-split') {
    const l = E.lines[n], x = { hand: true, date: l.date, text: l.text, qty: l.qty, price: l.price, unit: l.unit };
    if (l.ledger_id) { // move an hour (or half of a shorter session) onto its own line, at the out-of-hours rate for Access to Work
      const P = iedPayer(D, E.payer), R = P && P.kind === 'atw' && P.f ? awardRates(D, P.f) : null, part = l.unit === 'hours' ? (Number(l.qty) > 1 ? 1 : r2(l.qty / 2)) : 1;
      x.qty = part; if (R && l.unit === 'hours') { x.price = R.ooh; x.text = l.text + ' (out of hours)'; }
      if (l.unit === 'hours') l.qty = r2(l.qty - part); else x.price = '';
    }
    E.lines.splice(n + 1, 0, x); return draw();
  }
  if (act === 'ied-add-session') {
    const r = D.ready.find(x => x.id === t.dataset.id); E.lines = E.lines.filter(l => l.ledger_id || l.text || l.date);
    E.lines.push({ ledger_id: r.id, added: true, date: r.date, time: r.start_time, reference: r.reference, amount: r.amount, text: [svc(r.service), hmin(r.minutes), r.deaf_person].filter(Boolean).join(' · '), qty: 1, price: r.amount, unit: 'each' }); return draw();
  }
  if (act === 'ied-paste-open') { E.paste = ''; draw(); return root.querySelector('#ied-paste')?.focus(); }
  if (act === 'ied-paste-close') { E.paste = null; return draw(); }
  if (act === 'ied-paste-go') {
    const { out, bad } = iedParse(E.paste || '');
    if (bad.length) return flash(`Nothing added. Check row${bad.length === 1 ? '' : 's'} ${bad.slice(0, 8).join(', ')}: each needs a date, what it's for and a price.`, true);
    if (!out.length) return flash('Nothing to add. Paste the rows first.', true);
    E.lines = E.lines.filter(l => l.ledger_id || l.text || l.date).concat(out); E.paste = null; draw(); return flash(`${out.length} line${out.length === 1 ? '' : 's'} added.`);
  }
  if (act === 'ied-preview') return iedPreview(D);
  if (act === 'ied-save') {
    if (!E.id && !E.payer) return flash('Choose who pays.', true);
    const [pt, pid] = E.payer.split(/:(.+)/), lines = E.lines.filter(l => l.ledger_id || l.text.trim() || l.date || Number(l.price)); // a blank row isn't a line
    // only the order changed: nobody needs to type a reason for that
    const same = ls => iedPayload(ls).map(x => JSON.stringify(x)), was = E.id ? same(E.first) : [], now = same(lines);
    const reason = !E.reason.trim() && E.id && was.join() !== now.join() && was.sort().join() === now.sort().join() ? 'Lines put in a different order' : E.reason;
    t.disabled = true;
    const { data, error } = await sb.rpc('save_invoice', { p: { id: E.id || null, payer_type: pt, payer_id: E.id ? null : pid, email: E.email, po: E.po, notes: E.notes, issue_date: E.issue, due_date: E.due, reason, seen: E.seen || null, confirm: !!t.dataset.confirm,
      lines: iedPayload(lines) } });
    t.disabled = false;
    if (error) return flash(error.message, true);
    if (data.warnings) { E.warnings = data.warnings; draw(); return root.querySelector('[data-confirm]')?.scrollIntoView({ block: 'center' }); }
    S.ui.ied = null; S.ui.ftab = 'invoices'; S.ui.ifilter = 'draft';
    let err = null; try { await fn({ action: 'update', invoice_id: data.id }); } catch (e) { err = e.message; }
    await load();
    const s = D.invoices.length && S.data.invoices.find(x => x.id === data.id);
    return flash(err ? `Saved here (${money(data.total)}), but the CRM copy wasn't updated: ${err}` : `Draft saved: ${money(data.total)}. Check it, then press Send.${s && atwHeld(s) ? ' It needs something fixing first: see the Access to Work tab.' : ''}`, !!err);
  }
}

// ---------- 3. Interpreter pay (self-billing) ----------
function payView(D) {
  const unrun = D.ledger.filter(l => l.entry_type === 'interpreter_payout' && l.status === 'pending' && !l.pay_statement_id);
  const lm = lastMonth(), from = S.ui.pfrom || monthStart(lm), to = S.ui.pto || monthEnd(lm);
  const noAgree = [...new Set(unrun.map(l => l.person_id).filter(Boolean))].filter(id => !(D.people.find(p => p.id === id) || {}).self_bill_agreed_at);
  return `<h1>Interpreter pay</h1>
  <div class="card"><div class="row" style="justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap">
    <div><b>${money(unrun.reduce((s, l) => s + (l.direction === 'debit' ? -1 : 1) * Number(l.amount), 0))}</b> approved pay not in a pay run yet <span class="muted small">(${unrun.length} session${unrun.length === 1 ? '' : 's'})</span></div>
    <div class="row"><label class="small">From <input type="date" id="pr-from" value="${from}"></label><label class="small">To <input type="date" id="pr-to" value="${to}"></label><button data-act="pr-create">Create pay run</button></div></div>
    ${noAgree.length ? `<div class="msg err small" style="margin-top:10px">${noAgree.map(id => esc(pname(D, id))).join(', ')} ${noAgree.length === 1 ? 'hasn\'t' : 'haven\'t'} accepted the self-billing agreement yet. They can accept it in their interpreter portal; you can't approve a pay run until they have.</div>` : ''}
    <p class="muted small">ClickBSL self-bills: we issue the invoice on the interpreter's behalf (numbered SB-…). They see it in their portal and don't send us their own invoice.</p></div>
  ${D.runs.map(r => { const st = D.statements.filter(s => s.pay_run_id === r.id); const open = S.ui.propen === r.id || D.runs[0].id === r.id;
    return `<div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
      <div><h2 style="margin:0">Pay run ${fdatey(r.period_start)} – ${fdatey(r.period_end)}</h2><div class="muted small">${st.length} interpreter${st.length === 1 ? '' : 's'} · ${money(r.total)} · ${badge(r.status === 'approved' ? 'sent' : r.status === 'draft' ? 'pending' : 'paid').replace('Sent', 'Approved').replace('Pending', 'Draft')}</div></div>
      <div class="row">${r.status === 'draft' ? `<button class="sm" data-act="pr-approve" data-id="${r.id}">Approve &amp; issue statements</button><button class="sm sec" data-act="pr-delete" data-id="${r.id}">Delete draft</button>` : ''}
        ${r.status === 'approved' ? `<button class="sm" data-act="pr-paid" data-id="${r.id}">Mark all paid</button>` : ''}
        <button class="sm sec" data-act="pr-xero" data-id="${r.id}">Xero bills CSV</button><button class="sm sec" data-act="pr-bank" data-id="${r.id}">Payments list CSV</button><button class="sm sec" data-act="pr-revolut" data-id="${r.id}">Revolut bulk payment CSV</button>
        <button class="sm ghost" data-act="pr-toggle" data-id="${r.id}">${open ? 'Hide' : 'Show'}</button></div></div>
      ${open ? `<table style="margin-top:10px"><tr><th>Interpreter</th><th>Statement</th><th>Sessions</th><th>Net</th><th>VAT</th><th>Total</th><th></th></tr>
        ${st.map(s => { const p = D.people.find(x => x.id === s.interpreter_id) || {}; return `<tr><td><b>${esc(pname(D, s.interpreter_id))}</b><div class="muted small">${p.self_bill_agreed_at ? 'Self-billing agreed ' + fdatey(p.self_bill_agreed_at.slice(0, 10)) : '<span style="color:#9b1f1f">No self-billing agreement</span>'}${s.vat_number ? ' · VAT ' + esc(s.vat_number) : ''}</div>${bankCell(D, s.interpreter_id)}</td>
          <td>${esc(s.statement_no || 'Not issued')}${s.paid_at ? `<div class="muted small">paid ${fdatey(s.paid_at.slice(0, 10))}</div>` : ''}</td><td>${(s.lines || []).length}</td><td>${money(s.subtotal)}</td><td>${Number(s.vat) ? money(s.vat) : '–'}</td><td><b>${money(s.total)}</b></td>
          <td style="text-align:right"><button class="sm ghost" data-act="st-view" data-id="${s.id}">View</button></td></tr>`; }).join('')}</table>` : ''}</div>`; }).join('') || ''}${bankCard(D)}`;
}
// ---------- bank details for pay ----------
const bankOf = (D, id) => (D.bank || []).find(b => b.person_id === id);
const bankRecent = b => b && (Date.now() - new Date(b.updated_at)) < 14 * 864e5;
function bankCell(D, id) {
  if (!D.bank) return '';
  const b = bankOf(D, id);
  if (!b) return '<div class="small" style="color:#9b1f1f">No bank details yet</div>';
  return `<div class="muted small">${esc(b.sort)} · ${esc(b.account)}${bankRecent(b) ? ` <span class="b a">changed ${fdatey(b.updated_at.slice(0, 10))}</span>` : ''}</div>`;
}
function bankCard(D) {
  if (!D.bank) return `<div class="card" style="margin-top:16px"><h2>Bank details</h2><div class="empty small">Bank details aren't set up yet, or this sign-in can't see them (finance only, with the authenticator step).</div></div>`;
  const workers = D.people.filter(p => (p.roles || []).includes('interpreter')).sort((a, b) => pname(D, a.id).localeCompare(pname(D, b.id)));
  const missing = workers.filter(p => !bankOf(D, p.id)).length;
  return `<div class="card" style="margin-top:16px"><h2>Bank details</h2>
    <p class="muted small" style="margin-top:0">Interpreters, CSWs and note-takers add and change these in their portal. Every change emails finance and the person. Only the last few numbers show here; the full numbers go into the Revolut file. ${missing ? `<b>${missing} without bank details.</b>` : ''}</p>
    <table><tr><th>Name</th><th>Account</th><th>Last changed</th><th></th></tr>${workers.map(p => { const b = bankOf(D, p.id); return `<tr><td><b>${esc(pname(D, p.id))}</b><div class="muted small">${esc(p.email || '')}</div></td>
      <td>${b ? `${esc(b.account_name)}<div class="muted small">${esc(b.sort)} · ${esc(b.account)}</div>` : '<span class="muted small">Not added</span>'}</td>
      <td class="small">${b ? fdatey(b.updated_at.slice(0, 10)) + (b.updated_by_name ? ' by ' + esc(b.updated_by_name) : '') + (bankRecent(b) ? ' <span class="b a">recent</span>' : '') + (b.changes_90d > 1 ? `<div class="muted">${b.changes_90d} changes in 90 days</div>` : '') : ''}</td>
      <td style="text-align:right"><button class="sm ghost" data-act="bk-edit" data-id="${p.id}">${b ? 'Change' : 'Add'}</button></td></tr>
      ${S.ui.bkedit === p.id ? `<tr><td colspan="4" style="background:#f6f8fc"><div class="row" style="flex-wrap:wrap;gap:8px">
        <input id="fbk-name" placeholder="Name on account" autocomplete="off"><input id="fbk-sort" placeholder="Sort code" inputmode="numeric" maxlength="8" style="width:110px" autocomplete="off"><input id="fbk-acc" placeholder="Account number" inputmode="numeric" maxlength="8" style="width:140px" autocomplete="off">
        <button class="sm" data-act="bk-save" data-id="${p.id}">Save</button><button class="sm sec" data-act="bk-edit" data-id="">Cancel</button></div>
        <div class="muted small" style="margin-top:6px">Only enter details the person gave you directly. They'll get an email saying finance changed them.</div></td></tr>` : ''}`; }).join('')}</table></div>`;
}
function statementHtml(D, s) {
  const p = D.people.find(x => x.id === s.interpreter_id) || {}, run = D.runs.find(r => r.id === s.pay_run_id) || {};
  return `<img src="${LOGO}" alt="ClickBSL"><h1>Self-billed invoice ${esc(s.statement_no || '(draft)')}</h1>
    <div class="muted">Issued ${s.issued_at ? fdatey(s.issued_at.slice(0, 10)) : 'not yet'} · Sessions ${fdatey(run.period_start)} – ${fdatey(run.period_end)}</div>
    <div class="box"><div><b>Supplier</b><br>${esc(pname(D, s.interpreter_id))}<br>${esc(p.email || '')}${s.vat_number ? '<br>VAT no. ' + esc(s.vat_number) : ''}</div>
      <div><b>Customer</b><br>ClickBSL<br>clickbsl.com</div></div>
    <table><tr><th>Date</th><th>Reference</th><th>Service</th><th>Time</th><th>Billed</th><th>Miles</th><th class="r">Amount</th></tr>
    ${(s.lines || []).map(l => `<tr><td>${fdatey(l.date)}</td><td>${esc(l.reference || '')}</td><td>${l.minutes ? esc(svc(l.service)) : esc(l.description || 'Adjustment')}</td><td>${l.start_time ? esc(l.start_time) + '–' + esc(l.end_time || '') : ''}</td><td>${hmin(l.minutes)}</td><td>${l.miles ? esc(l.miles) : ''}</td><td class="r">${money(l.amount)}</td></tr>`).join('')}
    <tr class="tot"><td colspan="6">Net</td><td class="r">${money(s.subtotal)}</td></tr>
    ${Number(s.vat) ? `<tr class="tot"><td colspan="6">VAT</td><td class="r">${money(s.vat)}</td></tr>` : ''}
    <tr class="tot"><td colspan="6">Total payable</td><td class="r">${money(s.total)}</td></tr></table>
    <div class="note">This invoice was issued by ClickBSL on behalf of the supplier under a self-billing agreement. Please don't issue your own invoice for these sessions.${s.vat_number ? ' The VAT shown is your output tax due to HMRC.' : ''} Amounts include mileage and recharged expenses where they apply.</div>`;
}

// ---------- 4. Access to Work ----------
// AtW invoices cover half a month (1st–14th, 15th–end); the cron makes them on the 1st and the 15th. Each is checked before it can be sent
// (private.atw_invoice_issues); finance can override with a reason. Sending emails the award's manager a heads-up.
const atwHeld = i => i.payer_kind === 'atw' && i.status === 'draft' && (i.check_issues || []).length && !i.check_override;
function atwNextRun() {
  const d = new Date(); d.setHours(12, 0, 0, 0);
  if (d.getDate() < 15) { d.setDate(15); return ymd(d); }
  return ymd(new Date(d.getFullYear(), d.getMonth() + 1, 1, 12));
}
function atwInvoicesCard(D) {
  const drafts = D.invoices.filter(i => i.payer_kind === 'atw' && i.status === 'draft');
  const held = drafts.filter(atwHeld), ready = drafts.filter(i => !atwHeld(i));
  const sent = D.invoices.filter(i => i.payer_kind === 'atw' && ['sent', 'part_paid', 'paid'].includes(i.status)).slice(0, 8);
  const row = i => `<tr><td><b>${esc(i.payer_name)}</b><div class="muted small">${esc(i.atw_reference ? 'ATW ' + i.atw_reference : 'no ATW reference')} · ${esc(i.payer_email || 'no email')}</div></td>
    <td class="small">${fdatey(i.period_start)} – ${fdatey(i.period_end)}<div class="muted">${lineCount(i)}</div></td><td style="white-space:nowrap">${money(i.total)}</td>
    <td style="max-width:340px">${atwHeld(i) ? `<span class="b r">Needs fixing</span><ul class="small" style="margin:6px 0 0 16px;padding:0">${i.check_issues.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`
      : i.check_override ? `<span class="b a">Sent anyway</span><div class="muted small">${esc(i.check_override)}</div>` : '<span class="b g">Ready</span>'}</td>
    <td style="white-space:nowrap;text-align:right">${atwHeld(i) ? `<button class="sm sec" data-act="atw-recheck" data-id="${i.id}">Re-check</button><button class="sm ghost" data-act="atw-override" data-id="${i.id}">Send anyway…</button>`
      : `<button class="sm" data-act="inv-send" data-id="${i.id}">Send</button>`}${canEdit(i) ? `<button class="sm ghost" data-act="ied-open" data-id="${i.id}">Edit</button>` : ''}<button class="sm ghost" data-act="atw-form" data-id="${i.id}">Claim form</button></td></tr>`;
  return `<div class="card" style="margin-top:12px"><div class="row" style="justify-content:space-between;align-items:flex-end;flex-wrap:wrap;gap:8px">
    <div><h2 style="margin:0">Invoices to send</h2><div class="muted small">${FIN().atw_cycle === 'monthly' ? 'Access to Work invoices go out with the monthly run.' : `Created on the 15th (for the 1st–14th) and the 1st (for the 15th–end of last month). Next run: <b>${fdatey(atwNextRun())}</b>.`}</div></div>
    <button class="sm sec" data-act="atw-run">Create AtW invoices now</button></div>
  ${drafts.length ? `<table style="margin-top:10px"><tr><th>Client</th><th>Sessions</th><th>Total</th><th>Check</th><th></th></tr>${[...held, ...ready].map(row).join('')}</table>`
    : '<div class="empty">No Access to Work invoices waiting to go.</div>'}
  ${sent.length ? `<h3 style="margin:16px 0 6px">Recently sent</h3><table>${sent.map(i => `<tr><td>${esc(i.payer_name)}<div class="muted small">${esc(i.invoice_number ? 'INV ' + i.invoice_number : '')}</div></td><td class="small">${i.sent_at ? 'Sent ' + fdatey(i.sent_at.slice(0, 10)) : ''}${i.crm_send_alert_at ? '<div style="color:#9b1f1f">Sent from the CRM</div>' : ''}</td>
    <td class="small">${i.manager_notified_at ? 'Manager told ' + fdatey(i.manager_notified_at.slice(0, 10)) : `<span class="muted">Manager not emailed</span> <button class="sm ghost" data-act="atw-mgr" data-id="${i.id}">Email manager</button>`}</td><td>${invBadge(i)}</td>
    <td style="text-align:right"><button class="sm ghost" data-act="atw-form" data-id="${i.id}">Claim form</button></td></tr>`).join('')}</table>` : ''}
  <p class="muted small">Before an invoice can go, it's checked for: an award reference, sessions inside the award dates, the award not overspent, every booking priced on the award's rate card, an approved timesheet for each session, nothing already invoiced, and a client and manager email. When you send, the manager gets a short email saying Access to Work will ask them to confirm the claim. <b>Always send Access to Work invoices from here, not from the CRM</b>: a CRM send skips the check and the manager email, and finance gets an alert.</p></div>`;
}
// Working days from a to b (a excluded), less bank holidays: matches private.working_days
function workDays(a, b) {
  const hol = new Set(D_bh()), d = new Date(a + 'T12:00:00'), z = new Date(b + 'T12:00:00'); let n = 0;
  while (d < z) { d.setDate(d.getDate() + 1); const w = d.getDay(); if (w && w < 6 && !hol.has(ymd(d))) n++; }
  return n;
}
const D_bh = () => (S.data && S.data.cfg && S.data.cfg.bank_holidays) || [];
function atwMoneyCard(D) {
  const chaseDays = Number(FIN().atw_chase_days || 25), today = todayS();
  const unpaid = D.invoices.filter(i => i.payer_kind === 'atw' && ['sent', 'part_paid'].includes(i.status)).map(i => ({ i, wd: i.sent_at ? workDays(i.sent_at.slice(0, 10), today) : 0 })).sort((a, b) => b.wd - a.wd);
  const chase = unpaid.filter(x => x.wd >= chaseDays);
  S.ui.rem = S.ui.rem || {};
  const ticked = unpaid.filter(x => S.ui.rem[x.i.id]), tickedTot = ticked.reduce((s, x) => s + owing(x.i), 0);
  return `<div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>To chase</h2><div class="muted small">Sent and unpaid for ${chaseDays}+ working days. Access to Work doesn't say when it rejects a claim, so call them about these.</div>
      ${chase.length ? `<table style="margin-top:8px">${chase.map(({ i, wd }) => `<tr><td><b>${esc(i.payer_name)}</b><div class="muted small">${esc(i.invoice_number ? 'INV ' + i.invoice_number : '')} · ATW ${esc(i.atw_reference || '—')}</div></td><td class="small">${wd} working days<div class="muted">sent ${fdatey(i.sent_at.slice(0, 10))}</div></td><td>${money(owing(i))}</td></tr>`).join('')}</table>`
        : '<div class="empty">Nothing overdue with Access to Work.</div>'}
      ${unpaid.length > chase.length ? `<p class="muted small">${unpaid.length - chase.length} more waiting, sent under ${chaseDays} working days ago.</p>` : ''}</div>
    <div class="card"><h2>Record an Access to Work payment</h2><div class="muted small">Access to Work pays several invoices in one go. Tick the ones on the remittance, then record it: each is marked paid in the CRM and Xero.</div>
      ${unpaid.length ? `<table style="margin-top:8px">${unpaid.map(({ i }) => `<tr><td><input type="checkbox" data-change="rem-tick" data-id="${i.id}" ${S.ui.rem[i.id] ? 'checked' : ''}></td><td>${esc(i.payer_name)}<div class="muted small">${esc(i.invoice_number ? 'INV ' + i.invoice_number : '')}</div></td><td>${money(owing(i))}</td></tr>`).join('')}</table>
        <div class="row" style="margin-top:10px;flex-wrap:wrap;gap:8px"><label class="small">Amount received <input id="rem-amt" type="number" step="0.01" style="width:110px" placeholder="${tickedTot.toFixed(2)}"></label>
          <label class="small">Remittance ref <input id="rem-ref" style="width:140px"></label>
          <button class="sm" data-act="rem-go" ${ticked.length ? '' : 'disabled'}>Record ${ticked.length || ''} paid${ticked.length ? ' · ' + money(tickedTot) : ''}</button></div>`
        : '<div class="empty">No unpaid Access to Work invoices.</div>'}</div>
  </div>`;
}
function claimFormHtml(i) {
  const lines = (i.lines || []).filter(l => !l.adjustment), mins = lines.reduce((s, l) => s + Number(l.minutes || 0), 0);
  const sig = who => `<div style="flex:1;border:1px solid #cfd8e6;border-radius:8px;padding:12px"><b>${who}</b>
    <div style="margin-top:18px;border-bottom:1px solid #9aa8bf">Name</div><div style="margin-top:18px;border-bottom:1px solid #9aa8bf">${who.startsWith('Manager') ? 'Job title' : 'Signature'}</div>
    ${who.startsWith('Manager') ? '<div style="margin-top:18px;border-bottom:1px solid #9aa8bf">Signature</div>' : ''}<div style="margin-top:18px;border-bottom:1px solid #9aa8bf">Date</div></div>`;
  return `<img src="${LOGO}" alt="ClickBSL"><h1>Access to Work: record of support</h1>
    <div class="muted">${esc(i.invoice_number ? 'Invoice ' + i.invoice_number : 'Draft invoice')} · ${fdatey(i.period_start)} to ${fdatey(i.period_end)} · supplier ClickBSL</div>
    <div class="box"><div><b>Client</b><br>${esc(i.payer_name)}<br>Access to Work reference <b>${esc(i.atw_reference || '—')}</b></div><div><b>Total claimed</b><br>${money(i.total)}${Number(i.vat) ? ` incl. VAT ${money(i.vat)}` : ''}<br>${hmin(mins)} of support</div></div>
    <table><tr><th>Date</th><th>Support worker</th><th>Service</th><th>Start</th><th>Finish</th><th>Hours</th><th class="r">Cost (net)</th></tr>
    ${lines.map(l => `<tr><td>${fdatey(l.date)}</td><td>${esc(l.text || l.worker || '')}${l.late_cancel ? ' <span class="muted">(late cancellation)</span>' : ''}</td><td>${l.hand ? '' : l.support_type === 'csw' ? 'Communication support' : l.support_type === 'note_taker' ? 'Electronic note-taking' : 'BSL interpreting'}${l.hand ? '' : ' · ' + esc(svc(l.service))}</td>
      <td>${esc(l.ts_start || l.start_time || '')}</td><td>${esc(l.ts_end || '')}</td><td>${(Number(l.minutes || 0) / 60).toFixed(2)}</td><td class="r">${money(l.amount)}</td></tr>`).join('')}
    <tr class="tot"><td colspan="6">Net</td><td class="r">${money(i.subtotal)}</td></tr>${Number(i.vat) ? `<tr class="tot"><td colspan="6">VAT</td><td class="r">${money(i.vat)}</td></tr>` : ''}<tr class="tot"><td colspan="6">Total</td><td class="r">${money(i.total)}</td></tr></table>
    <h2>Confirmation</h2><p>We confirm the support above was provided on the dates and times shown.</p>
    <div style="display:flex;gap:16px;margin-top:8px">${sig('Client')}${sig('Manager or workplace contact')}</div>
    <div class="note">Claim online: upload the ClickBSL invoice to your Access to Work claim; Access to Work then emails your manager to approve it. Claim on paper: sign this sheet with your manager and send it with your claim form and the invoice.</div>`;
}
// ---------- 4a. Award letters kept on each award ----------
// Finance only, enforced in the database (award_letters.sql). Opening a letter is recorded first; only then can the file be fetched.
const AL_TYPES = { pdf: 'application/pdf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic' };
const alExt = name => (String(name || '').match(/\.([a-z0-9]+)$/i) || ['', ''])[1].toLowerCase();
const alShows = ext => ['pdf', 'jpg', 'jpeg', 'png', 'webp'].includes(ext); // the rest download
const lettersOf = (D, id) => (D.letters || []).filter(l => l.funding_id === id);
const alWhen = t => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
function alPanel(D) {
  const U = S.ui.al, f = U && D.funding.find(x => x.id === U.id); if (!f) return '';
  const xs = lettersOf(D, f.id);
  const row = l => { const log = U.log.filter(g => g.letter_id === l.id);
    return `<div style="padding:12px 0;border-top:1px solid #e2e8f2"><div class="row" style="justify-content:space-between;align-items:flex-start;gap:12px">
      <div style="min-width:0"><b>${l.letter_date ? 'Letter dated ' + fdatey(l.letter_date) : 'No date recorded'}</b><div class="small muted">${esc(l.file_name)}</div>${l.note ? `<div class="small">${esc(l.note)}</div>` : ''}</div>
      <button class="sm" data-act="al-view" data-id="${l.id}" aria-label="${alShows(alExt(l.file_path)) ? 'Open' : 'Download'} ${esc(l.file_name)}">${alShows(alExt(l.file_path)) ? 'Open' : 'Download'}</button></div>
      <details class="small" style="margin-top:6px"><summary style="cursor:pointer">Who added or opened it</summary>
        <ul style="margin:6px 0 0 18px;padding:0;line-height:1.6">${log.map(g => `<li>${esc(g.by_name || 'Someone')} ${g.action} it, ${alWhen(g.at)}</li>`).join('') || `<li>Added ${alWhen(l.added_at)}</li>`}</ul></details></div>`; };
  return `<div class="ov"><div class="card ov-box" role="dialog" aria-modal="true" aria-label="Award letters" tabindex="-1" style="max-width:680px">
    <div class="row ov-head" style="justify-content:space-between;align-items:flex-start;flex-wrap:nowrap"><div style="min-width:0"><h2 style="margin:0">Award letters</h2>
      <div class="muted small">${esc(f.holder_name || '')} · ${esc(f.atw_reference ? 'ATW ' + f.atw_reference : f.reference)}${f.end_date ? ' · award ends ' + fdatey(f.end_date) : ''}</div></div>
      <button class="sm sec" style="flex:none" data-act="al-close">Close</button></div>
    <p class="muted small" style="margin:14px 0">Only people with Finance access can see these. Each time a letter is added or opened, your name and the time are recorded.</p>
    ${xs.length ? xs.map(row).join('') : '<div class="empty">No letters on this award yet.</div>'}
    <div style="border-top:1px solid #e2e8f2;padding-top:14px;margin-top:6px"><h3 style="margin:0 0 8px">Add a letter</h3>
      <div class="grid g2"><label class="small">The letter (PDF, Word or photo)<br><input id="al-file" type="file" accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.webp,.heic" style="width:100%"></label>
        <label class="small">Date on the letter<br><input id="al-date" type="date" max="${todayS()}"></label></div>
      <label class="small" style="display:block;margin-top:10px">Note <span class="muted">(optional)</span><br><input id="al-note" maxlength="500" style="width:100%" placeholder="e.g. Page 2 of 2"></label>
      <div class="row" style="margin-top:12px"><button data-act="al-add">Add letter</button><span class="muted small">Older letters stay here. Adding one doesn't change the award's rates or dates.</span></div></div>
  </div></div>`;
}
// ---- Client details: staff-only extras (person_details). Saving sends nothing and doesn't go to the CRM. ----
const CD = [['job_title', 'Job title', 200], ['manager_phone', "Manager's phone", 50], ['workplace_address', 'Workplace address', 500, 1], ['second_manager', 'Second manager', 500, 1], ['notes', 'Notes', 2000, 1]];
function cdPanel(D) {
  const U = S.ui.cd, f = U && D.funding.find(x => x.id === U.id); if (!f) return '';
  return `<div class="ov"><div class="card ov-box" role="dialog" aria-modal="true" aria-label="Client details" tabindex="-1" style="max-width:680px">
    <div class="row ov-head" style="justify-content:space-between;align-items:flex-start;flex-wrap:nowrap"><div style="min-width:0"><h2 style="margin:0">${esc(ltrName(D, f))}</h2><div class="muted small">Client details</div></div>
      <button class="sm sec" style="flex:none" data-act="cd-close">Close</button></div>
    <p class="muted small" style="margin:14px 0">Only staff can see these: not the client, their organisation or interpreters. Saving doesn't send anything to anyone.</p>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr))">${CD.map(([k, l, max, long]) => `<label class="small" ${long ? 'style="grid-column:1/-1"' : ''}>${l}<br>${long ? `<textarea id="cd-${k}" rows="${k === 'notes' ? 5 : 3}" maxlength="${max}" style="width:100%">${esc(U.row[k] || '')}</textarea>` : `<input id="cd-${k}" maxlength="${max}" value="${esc(U.row[k] || '')}" style="width:100%">`}</label>`).join('')}</div>
    <div class="row" style="margin-top:12px"><button data-act="cd-save">Save details</button></div></div></div>`;
}
// who added or opened the letters on this award, newest first
async function alLog(D, id) {
  const ids = lettersOf(D, id).map(l => l.id);
  return ids.length ? q(sb.from('award_letter_log').select('letter_id,action,by_name,at').in('letter_id', ids).order('at', { ascending: false }).limit(500)) : [];
}
async function alUpload(file, ext) {
  const path = `${S.user.id}/${crypto.randomUUID()}.${ext}`, type = AL_TYPES[ext];
  const { error } = await sb.storage.from('award-letters').upload(path, new Blob([file], { type }), { contentType: type, cacheControl: '0' }); if (error) throw error;
  return path;
}
async function alReload() { const id = S.ui.al.id; S.data = await LOAD(); if (S.ui.al && S.ui.al.id === id) S.ui.al.log = await alLog(S.data, id); draw(); }
async function alAct(act, t, D) {
  if (act === 'al-open') {
    // opening the panel redraws the page, which would lose rates or managers typed in but not saved
    if (ratesUnsaved()) return flash('Press Save rates and managers first, so what you typed isn\'t lost.', true);
    S.ui.al = { id: t.dataset.id, log: await alLog(D, t.dataset.id) }; return draw();
  }
  if (act === 'al-close') { S.ui.al = null; return draw(); }
  if (act === 'cd-open') {
    if (ratesUnsaved()) return flash('Press Save rates and managers first, so what you typed isn\'t lost.', true);
    const f = D.funding.find(x => x.id === t.dataset.id), { data, error } = await sb.from('person_details').select('*').eq('person_id', f.holder_id).maybeSingle();
    if (error) return flash(error.message, true);
    S.ui.cd = { id: f.id, person: f.holder_id, row: data || {} }; draw(); return root.querySelector('.ov-box')?.focus({ preventScroll: true });
  }
  if (act === 'cd-close') { S.ui.cd = null; return draw(); }
  if (act === 'cd-save') {
    const row = { person_id: S.ui.cd.person }; CD.forEach(([k]) => { row[k] = root.querySelector('#cd-' + k).value.trim() || null; });
    t.disabled = true; const { error } = await sb.from('person_details').upsert(row);
    if (error) { t.disabled = false; return flash(error.message, true); }
    S.ui.cd = null; draw(); return flash('Details saved.');
  }
  if (act === 'al-add') {
    const f = root.querySelector('#al-file').files[0], date = root.querySelector('#al-date').value, note = root.querySelector('#al-note').value;
    if (!f) return flash('Choose the letter first.', true);
    const ext = alExt(f.name), type = AL_TYPES[ext];
    if (!type) return flash('That file can\'t be added. Use a PDF, a Word file or a photo.', true);
    if (f.size > 20 * 1024 * 1024) return flash('That file is too big (20 MB max).', true);
    if (!date) return flash('Add the date on the letter.', true);
    if (date > todayS()) return flash('The letter\'s date can\'t be in the future.', true);
    t.disabled = true; t.textContent = 'Adding…';
    try {
      const path = await alUpload(f, ext);
      const { error } = await sb.rpc('add_award_letter', { p: { funding_id: S.ui.al.id, letter_date: date, file_path: path, file_name: f.name, note } }); if (error) throw error;
    } catch (e) { t.disabled = false; t.textContent = 'Add letter'; throw e; }
    await alReload(); return flash('Letter added.');
  }
  if (act === 'al-view') {
    const l = D.letters.find(x => x.id === t.dataset.id), ext = alExt(l.file_path), shows = alShows(ext);
    const w = shows ? window.open('', '_blank') : null; // opened now, before waiting, or the browser blocks it
    if (shows && !w) return flash('Your browser blocked the new window. Allow pop-ups for this page and try again.', true);
    if (w) w.document.write('<p style="font-family:system-ui;padding:24px">Opening the letter…</p>');
    t.disabled = true;
    try {
      const { data: o, error } = await sb.rpc('open_award_letter', { p_id: l.id }); if (error) throw error;
      const { data: file, error: de } = await sb.storage.from('award-letters').download(o.file_path); if (de) throw de;
      const url = URL.createObjectURL(new Blob([file], { type: AL_TYPES[ext] || 'application/octet-stream' }));
      if (w) w.location.replace(url);
      else { const a = document.createElement('a'); a.href = url; a.download = o.file_name; document.body.appendChild(a); a.click(); a.remove(); }
      setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
    } catch (e) { if (w) w.close(); t.disabled = false; throw e; }
    return alReload();
  }
}
function atwView(D) {
  const m = S.ui.amonth || lastMonth(), a = monthStart(m), z = monthEnd(m);
  const accts = D.funding.filter(f => f.funding_type === 'atw');
  const rowsFor = f => D.ledger.filter(l => l.entry_type === 'charge' && l.funding_id === f.id && l.status !== 'void' && l.entry_date >= a && l.entry_date <= z).sort((x, y) => x.entry_date < y.entry_date ? -1 : 1);
  return `<div class="row" style="justify-content:space-between;align-items:flex-end"><h1 style="margin:0">Access to Work</h1>
    <div class="row"><label class="small">Claim month <input type="month" value="${m}" data-change="amonth"></label><button class="sm sec" data-act="atw-csv">Export month CSV</button></div></div>
  ${atwInvoicesCard(D)}
  ${atwMoneyCard(D)}
  <div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between;margin-bottom:12px"><h2 style="margin:0">Awards</h2><button class="sm mag" data-act="ltr-open">Enter award letter</button></div>${accts.length ? `<table><tr><th>Client</th><th>Award</th><th>Used</th><th>End date</th><th>Rates <span class="muted small">(from the award letter)</span></th><th>Manager <span class="muted small">(confirms the claim)</span></th><th>${monthName(m)}</th><th></th></tr>
    ${accts.map(f => { const rs = rowsFor(f), al = fundAlert(f); return `<tr><td><b>${esc(f.holder_name || '')}</b><div class="muted small">${esc(f.atw_reference ? 'ATW ' + f.atw_reference : f.reference)}</div></td>
      <td>${money(f.award_amount)}</td><td style="min-width:140px"><div class="bar"><i style="width:${funded(f)}%;background:${funded(f) >= 90 ? '#d43b3b' : '#004899'}"></i></div><div class="small muted">${money(f.amount_remaining)} left</div></td>
      <td>${fdatey(f.end_date)}${al ? `<div>${badge(al === 'ending' ? 'pending' : al).replace('Pending', 'Ending soon')}</div>` : ''}</td>
      <td style="min-width:150px"><label class="small">Hourly £<input class="rt-hr" data-id="${f.id}" type="number" step="0.01" min="0" value="${esc(f.hourly_rate ?? '')}" style="width:70px"></label><br><label class="small">Out of hours £<input class="rt-ooh" data-id="${f.id}" type="number" step="0.01" min="0" value="${esc(f.out_of_hours_rate ?? '')}" placeholder="card %" style="width:70px"></label></td>
      <td style="min-width:220px"><input class="mg-name" data-id="${f.id}" placeholder="Name" value="${esc(f.manager_name || '')}" style="width:100%;margin-bottom:4px"><input class="mg-email" data-id="${f.id}" type="email" placeholder="Email" value="${esc(f.manager_email || '')}" style="width:100%">${f.manager_email ? '' : '<div class="small" style="color:#9b1f1f">Needed before invoices can go</div>'}</td>
      <td>${rs.length} session${rs.length === 1 ? '' : 's'}<div class="muted small">${money(rs.reduce((s, l) => s + Number(l.amount), 0))}</div></td>
      <td style="text-align:right">${rs.length ? `<button class="sm" data-act="atw-sheet" data-id="${f.id}">Claim sheet</button>` : ''}${D.letters ? `<button class="sm sec" style="margin-top:6px;white-space:nowrap" data-act="al-open" data-id="${f.id}">Letters (${lettersOf(D, f.id).length})</button>` : ''}${f.holder_id ? `<button class="sm sec" style="margin-top:6px" data-act="cd-open" data-id="${f.id}">Details</button>` : ''}</td></tr>`; }).join('')}</table>
    <div class="row" style="margin-top:10px"><button class="sm" data-act="mg-save">Save rates and managers</button><span class="muted small">Unsent invoices on that award are checked again when you save. Out of hours: the whole session (evenings, early starts, weekends and bank holidays) is billed at that rate; leave it blank to use the rate card's percentage. New rates apply to sessions approved from now on; sessions already approved keep their price.</span></div>`
    : '<div class="empty">No Access to Work accounts yet.</div>'}
  <p class="muted small">The claim sheet lists each session's date, times, hours and cost for the client's Access to Work claim form. Amounts are before VAT; the invoice shows the VAT.</p></div>${ltrPanel(D)}`;
}

// ---------- 4b. Enter award letter ----------
// Finance types in what the letter says, with the letter beside the boxes if they add it, and save_award_letter stores it.
// On Save the letter is kept in Letters on that award (award_letters.sql). Nothing reads the letter automatically (Steve, 30 Dec 2026).
const LTR = [['atw_reference', 'Access to Work reference'], ['award_letter_date', 'Date of the letter', 'date'], ['start_date', 'Award starts', 'date'], ['end_date', 'Award ends', 'date'],
  ['award_amount', 'Award amount £', 'number'], ['hourly_rate', 'Hourly rate £', 'number'], ['out_of_hours_rate', 'Out-of-hours rate £', 'number'],
  ['hours_allowed', 'Hours allowed', 'number'], ['hours_allowed_period', 'Hours are per', 'period'], ['atw_adviser_name', 'Adviser'], ['atw_adviser_email', "Adviser's email"]];
const LTR_HINT = { award_amount: 'For communication support, if the letter lists other costs too.', out_of_hours_rate: "Leave blank if the letter doesn't give one. The rate card's percentage is used instead." };
const ltrType = k => (LTR.find(x => x[0] === k) || [])[2];
const ltrAwards = D => D.funding.filter(f => f.funding_type === 'atw');
const ltrName = (D, f) => f.holder_name || pname(D, f.holder_id);
const ratesUnsaved = () => [...root.querySelectorAll('.rt-hr,.rt-ooh,.mg-name,.mg-email')].some(e => e.value !== e.defaultValue);
function ltrTarget(D) {
  const [t, id] = String(S.ui.ltr.target || '').split(':');
  if (t === 'fund') { const f = D.funding.find(x => x.id === id); return f ? { f, name: ltrName(D, f) } : null; }
  if (t === 'person') return { name: pname(D, id), person: id };
  return null;
}
function ltrFill(D) { // the boxes: what's been typed, or what's already stored when correcting an award
  const U = S.ui.ltr, T = ltrTarget(D), cur = U.mode === 'update' && T && T.f || {};
  U.vals = Object.fromEntries(LTR.map(([k]) => [k, String(U.typed[k] ?? cur[k] ?? '')]));
  U.ok = false;
}
const ltrShow = (k, v) => v == null || v === '' ? 'blank' : ltrType(k) === 'date' ? fdatey(v) : /amount|rate/.test(k) ? money(v) : String(v);
const ltrSame = (k, a, b) => { a = a ?? ''; b = b ?? ''; return ltrType(k) === 'number' && a !== '' && b !== '' ? Number(a) === Number(b) : String(a).trim() === String(b).trim(); };
function ltrPreview() {
  const U = S.ui.ltr;
  return U.files.map((f, n) => `<div style="margin-bottom:12px"><div class="row small" style="justify-content:space-between;gap:8px;margin-bottom:4px"><b>${esc(f.name)}</b>${f.url ? `<a href="${f.url}" target="_blank" rel="noopener">Open in a new tab</a>` : ''}</div>
    ${f.kind === 'pdf' ? `<iframe src="${f.url}" title="Award letter, file ${n + 1}" style="width:100%;height:70vh;border:1px solid #cfd8e6;border-radius:8px"></iframe>`
      : f.kind === 'image' ? `<img src="${f.url}" alt="Award letter, page ${n + 1}" style="width:100%;border:1px solid #cfd8e6;border-radius:8px">`
      : '<div class="msg">This kind of file can\'t be shown here. Open it on your computer and type from there. It will still be kept.</div>'}</div>`).join('');
}
function ltrPanel(D) {
  const U = S.ui.ltr; if (!U) return '';
  const T = ltrTarget(D), old = T && T.f || null, wide = U.files.length > 0;
  const opt = (v, l) => `<option value="${esc(v)}" ${U.target === v ? 'selected' : ''}>${esc(l)}</option>`;
  const awards = ltrAwards(D).sort((a, b) => ltrName(D, a).localeCompare(ltrName(D, b)) || String(b.end_date || '').localeCompare(String(a.end_date || ''))), has = new Set(awards.map(f => f.holder_id));
  const clients = D.people.filter(p => (p.roles || []).includes('client') && !has.has(p.id)).map(p => [p.id, pname(D, p.id)]).sort((a, b) => a[1].localeCompare(b[1]));
  const field = ([k, l, type]) => { const v = U.vals[k];
    const input = type === 'period' ? `<select data-ltr="${k}" style="width:100%"><option value=""></option>${['week', 'month', 'year'].map(x => `<option ${v === x ? 'selected' : ''}>${x}</option>`).join('')}</select>`
      : `<input data-ltr="${k}" ${type ? `type="${type}"` : k === 'atw_adviser_email' ? 'type="email"' : ''} ${type === 'number' ? 'step="0.01" min="0"' : ''} value="${esc(v)}" style="width:100%">`;
    const hint = [old ? `${U.mode === 'new' ? 'Last award' : 'We hold now'}: <b>${esc(ltrShow(k, old[k]))}</b>` : '', LTR_HINT[k] || ''].filter(Boolean);
    return `<div><label class="small"><b>${esc(l)}</b><br>${input}</label>${hint.map(h => `<div class="small muted" style="margin-top:3px">${h}</div>`).join('')}</div>`; };
  const form = `<label class="small"><b>Whose award is this?</b><br><select data-change="ltr-target" style="width:100%"><option value="">Choose…</option>
      <optgroup label="Awards we hold">${awards.map(f => opt('fund:' + f.id, `${ltrName(D, f)}${f.atw_reference ? ' · ' + f.atw_reference : ''}${f.end_date ? ' · ends ' + fdatey(f.end_date) : ' · no dates yet'}`)).join('')}</optgroup>
      ${clients.length ? `<optgroup label="Clients with no award yet">${clients.map(([id, n]) => opt('person:' + id, n)).join('')}</optgroup>` : ''}</select></label>
    ${old ? `<div class="small" style="margin-top:10px" role="radiogroup" aria-label="Where to save it"><label style="display:block;margin-bottom:4px"><input type="radio" name="ltr-mode" data-change="ltr-mode" value="new" ${U.mode === 'new' ? 'checked' : ''}> It's a renewal: add a new award and keep the old one as it is</label>
      <label style="display:block"><input type="radio" name="ltr-mode" data-change="ltr-mode" value="update" ${U.mode === 'update' ? 'checked' : ''}> Correct or fill in this award</label></div>` : ''}
    ${T && !old ? '<div class="small muted" style="margin-top:8px">This adds their first award.</div>' : ''}
    ${T && U.mode ? `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-top:14px">${LTR.map(field).join('')}</div>
    <label class="small" style="display:flex;gap:8px;align-items:flex-start;margin-top:16px"><input type="checkbox" data-change="ltr-ok" ${U.ok ? 'checked' : ''}> <span>I've checked every box against the letter. These rates and dates decide what we invoice.</span></label>
    <div class="row" style="margin-top:10px"><button data-act="ltr-save" ${U.ok && !U.busy ? '' : 'disabled'}>${U.busy ? 'Saving…' : U.mode === 'new' ? 'Save as a new award' : 'Save to this award'}</button></div>
    <p class="muted small">New rates apply to sessions approved from now on. Unsent invoices on this award are checked again when you save.</p>` : ''}`;
  return `<div class="ov"><div class="card ov-box" role="dialog" aria-modal="true" aria-label="Enter award letter" tabindex="-1" style="max-width:${wide ? 1240 : 680}px">
    <div class="row ov-head" style="justify-content:space-between;align-items:flex-start;flex-wrap:nowrap"><div style="min-width:0"><h2 style="margin:0">Enter award letter</h2><div class="muted small">Type in what the letter says. Nothing is saved until you press Save.</div></div>
      <button class="sm sec" style="flex:none" data-act="ltr-close">Close</button></div>
    ${U.err ? `<div class="msg err" role="alert">${esc(U.err)}</div>` : ''}
    <label class="small" style="display:block;margin:14px 0"><b>The letter</b> <span class="muted">(PDF, Word, or photos of every page)</span><br><input type="file" id="ltr-file" data-change="ltr-files" multiple accept=".pdf,.doc,.docx,image/*,.heic" style="width:100%">
      <span class="muted">${wide ? 'Choosing again replaces the letter below. ' : ''}It's kept in <b>Letters</b> on the award, which only Finance can open. You can leave it out if you're only correcting something.</span></label>
    ${wide ? `<div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));align-items:start"><div>${ltrPreview()}</div><div>${form}</div></div>` : form}
  </div></div>`;
}
async function ltrPrepare(file) { // photos are made smaller, so a letter photographed on a phone isn't huge
  const ext = alExt(file.name), kind = ext === 'pdf' || file.type === 'application/pdf' ? 'pdf' : ext === 'doc' || ext === 'docx' ? 'word' : /^image\//.test(file.type) || (AL_TYPES[ext] || '').startsWith('image/') ? 'image' : '';
  if (!kind) throw new Error(`${file.name} can't be added. Use a PDF, a Word file, or a photo.`);
  if (file.size > 20 * 1024 * 1024) throw new Error(`${file.name} is too big (20 MB max).`);
  if (kind !== 'image') return { name: file.name, kind, url: kind === 'pdf' ? URL.createObjectURL(new Blob([file], { type: 'application/pdf' })) : null, keep: file, ext: kind === 'pdf' ? 'pdf' : ext };
  const src = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = src;
    try { await img.decode(); } catch (_) {
      if (ext === 'heic') return { name: file.name, kind: 'other', url: null, keep: file, ext }; // most browsers can't show an iPhone HEIC, but it can still be kept
      throw new Error(`${file.name} can't be opened here. Save the photo as a JPG and try again.`);
    }
    const k = Math.min(1, 2200 / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.88));
    return { name: file.name.replace(/\.[a-z0-9]+$/i, '') + '.jpg', kind, url: URL.createObjectURL(blob), keep: blob, ext: 'jpg' };
  } finally { URL.revokeObjectURL(src); }
}
// Keeping the letter: the files go to the private store before the details are saved, then are listed on the award once it's known.
async function ltrUpload(U) {
  for (const f of U.files) if (!f.path) f.path = await alUpload(f.keep, f.ext); // a second try doesn't send them twice
}
async function ltrKeep(U, fundingId, date) {
  for (const [n, f] of U.files.entries()) if (!f.kept) {
    const { error } = await sb.rpc('add_award_letter', { p: { funding_id: fundingId, letter_date: date, file_path: f.path, file_name: f.name, note: U.files.length > 1 ? `Page ${n + 1} of ${U.files.length}` : '' } });
    if (error) throw error; f.kept = true;
  }
}
function ltrDrop() { ((S.ui.ltr || {}).files || []).forEach(f => f.url && URL.revokeObjectURL(f.url)); }
async function ltrAct(act, t, D) {
  const U = S.ui.ltr;
  if (act === 'ltr-open') {
    if (ratesUnsaved()) return flash('Press Save rates and managers first, so what you typed isn\'t lost.', true);
    S.ui.ltr = { files: [], typed: {}, vals: {}, mode: '', target: '' }; return draw();
  }
  if (!U || U.busy) return;
  if (act === 'ltr-close') {
    if ((U.files.length || Object.keys(U.typed).length) && !confirm('Close without saving?')) return;
    ltrDrop(); S.ui.ltr = null; return draw();
  }
  if (act === 'ltr-files') {
    const picked = [...t.files]; if (!picked.length) return;
    U.err = null;
    try {
      if (picked.length > 8) throw new Error('Choose one letter at a time (up to 8 pages of photos).');
      const files = []; for (const f of picked) files.push(await ltrPrepare(f));
      if (S.ui.ltr !== U) return; // closed while the photos were being made smaller
      ltrDrop(); U.files = files; U.ok = false;
    } catch (e) { if (S.ui.ltr !== U) return; U.err = e.message; }
    return draw();
  }
  if (act === 'ltr-target') { U.target = t.value; U.typed = {}; U.err = null; const T = ltrTarget(D); U.mode = T && !T.f ? 'new' : ''; ltrFill(D); return draw(); }
  if (act === 'ltr-mode') { U.mode = t.value; U.err = null; ltrFill(D); return draw(); }
  if (act === 'ltr-ok') { U.ok = t.checked; root.querySelector('[data-act="ltr-save"]').disabled = !U.ok; return; }
  if (act === 'ltr-save') {
    const T = ltrTarget(D); if (!T || !U.mode || !U.ok) return;
    const V = U.vals, cur = U.mode === 'update' ? T.f : {}, keys = LTR.map(x => x[0]).filter(k => !ltrSame(k, V[k], cur[k]));
    const date = V.award_letter_date, stop = m => { U.busy = false; U.err = m; draw(); root.querySelector('.ov-box').scrollTop = 0; };
    if (!keys.length && !U.files.length) return stop('Nothing has changed, so there\'s nothing to save.');
    if (U.mode === 'new' && !(V.start_date && V.end_date && V.award_amount)) return stop('A new award needs a start date, an end date and an amount.');
    if (V.start_date && V.end_date && V.end_date <= V.start_date) return stop('The end date must be after the start date.');
    if (U.files.length && !date) return stop('Add the date of the letter, so it can be kept with this award.');
    if (date > todayS()) return stop('The letter\'s date can\'t be in the future.');
    // typing a renewal over the old award would count last year's spending against this year's money
    if (U.mode === 'update' && T.f.start_date && T.f.end_date && V.start_date && daysTo(V.start_date) - daysTo(T.f.start_date) > 60
      && !confirm(`These dates look like a renewal: the award we hold runs from ${fdatey(T.f.start_date)} to ${fdatey(T.f.end_date)}. Saving here replaces that award. Press Cancel, then choose "It's a renewal", to keep it.\n\nReplace it anyway?`)) return;
    U.busy = true; U.err = null; draw();
    try { await ltrUpload(U); } catch (e) { return stop(`Nothing has been saved, because the letter couldn't be kept: ${e.message}. Try again.`); }
    let id = T.f && T.f.id, data = null;
    if (keys.length) {
      const r = await sb.rpc('save_award_letter', { p: { mode: U.mode, funding_id: T.f ? T.f.id : null, holder_id: T.person || null,
        fields: Object.fromEntries(keys.map(k => [k, V[k].trim()])), seen: U.mode === 'update' ? Object.fromEntries(keys.map(k => [k, cur[k] ?? null])) : {} } });
      if (r.error) return stop(r.error.message);
      data = r.data; id = data.id;
    }
    const kept = U.files.length > 0; let lost = ''; try { await ltrKeep(U, id, date); } catch (e) { lost = e.message; }
    ltrDrop(); S.ui.ltr = null; await load();
    const did = data ? `${U.mode === 'new' ? 'new award saved' : 'award updated'}. ${money(data.remaining)} left.` : 'the details already matched.';
    if (lost) return flash(`${T.name}: ${did} But the letter wasn't kept (${lost}). Add it with the Letters button on the award.`, true);
    return flash(`${T.name}: ${did}${kept ? ' The letter is in Letters.' : ''}`);
  }
}
function ltrInput(e) { // keep what's typed without redrawing; a change after ticking needs a fresh tick
  const k = e.target.dataset.ltr, U = S.ui.ltr; if (!k || !U) return;
  U.vals[k] = U.typed[k] = e.target.value;
  if (U.ok) { U.ok = false; root.querySelector('[data-change="ltr-ok"]').checked = false; root.querySelector('[data-act="ltr-save"]').disabled = true; }
}


// ---------- 5. Minutes & plans ----------
function plansView(D) {
  const P = D.cfg.products || {}, m = thisMonth();
  const accts = D.funding.filter(f => ['prepaid_credit', 'subscription'].includes(f.funding_type));
  const live = accts.filter(f => ['active', 'low'].includes(f.status));
  const ev = D.events.slice(0, 40), odd = D.events.filter(e => !['ok', 'duplicate'].includes(e.outcome));
  const cashM = D.events.filter(e => e.outcome === 'ok' && e.received_at.slice(0, 7) === m).reduce((s, e) => s + Number(e.amount || 0), 0);
  const holders = [...new Map(D.funding.filter(f => f.holder_id).map(f => [f.holder_id, f.holder_name || pname(D, f.holder_id)])).entries()];
  return `<h1>Minutes &amp; plans</h1>
  <div class="tiles">${tile('Prepaid accounts', live.filter(f => f.funding_type === 'prepaid_credit').length, 'active')}${tile('Home plans', live.filter(f => f.funding_type === 'subscription').length, 'active')}
    ${tile('Minutes left', num(live.reduce((s, f) => s + Number(f.minutes_remaining || 0), 0)), 'across all accounts')}${tile('Paid this month', money(cashM), 'packs and plans', '')}</div>
  ${odd.length ? `<div class="msg err" style="margin:12px 0">${odd.length} payment${odd.length === 1 ? '' : 's'} came in but couldn't be matched to a person or product. Check them below and record them by hand.</div>` : ''}
  <div class="grid g2" style="margin-top:12px">
    <div class="card"><h2>Accounts</h2>${accts.length ? `<table><tr><th>Who</th><th>Type</th><th>Minutes</th><th>Status</th></tr>${accts.map(f => `<tr><td><b>${esc(f.holder_name || '')}</b><div class="muted small">${esc(f.reference)}${f.end_date ? ' · to ' + fdatey(f.end_date) : ''}</div></td><td class="small">${f.funding_type === 'subscription' ? 'Home plan' : 'Prepaid'}</td><td class="small">${num(f.minutes_remaining)} left of ${num(f.minutes_allowance)}</td><td>${badge(f.status)}</td></tr>`).join('')}</table>` : '<div class="empty">No prepaid or plan accounts yet.</div>'}</div>
    <div class="card"><h2>Record a payment</h2><p class="muted small">For bank transfers or anything the payment link didn't catch. It tops up or starts their minutes straight away.</p>
      <div class="grid g2"><label class="small">Who paid<br><select id="mp-holder"><option value="">Choose…</option>${holders.map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('')}</select></label>
      <label class="small">What for<br><select id="mp-item" data-change="mp-item"><option value="">Choose…</option>${Object.entries(P).map(([k, p]) => `<option value="${k}">${esc(p.label)} (${money(p.price)})</option>`).join('')}</select></label>
      <label class="small">Amount (£)<br><input id="mp-amount" type="number" step="0.01" min="0"></label><label class="small">Bank reference<br><input id="mp-ref" placeholder="e.g. BACS ref"></label></div>
      <div style="margin-top:10px"><button data-act="mp-go">Record payment</button></div></div>
  </div>
  <div class="card" style="margin-top:16px"><h2>Recent payments</h2>${ev.length ? `<table><tr><th>When</th><th>Who</th><th>What</th><th>Amount</th><th>Result</th></tr>${ev.map(e => `<tr><td class="small">${new Date(e.received_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td><td class="small">${esc(e.email || (e.detail && e.detail.funding_reference) || '')}</td><td class="small">${esc((P[e.item] || {}).label || e.item || '')}<div class="muted">${esc(e.source === 'ghl' ? 'CRM' : e.source || '')}</div></td><td>${money(e.amount)}</td><td>${e.outcome === 'ok' ? '<span class="b g">Matched</span>' : e.outcome === 'duplicate' ? '<span class="b">Duplicate</span>' : `<span class="b r">${esc(label(e.outcome || 'error'))}</span>`}</td></tr>`).join('')}</table>` : '<div class="empty">No payments yet.</div>'}
  <p class="muted small">Refunds are made in the CRM (Payments → Transactions). Record the matching credit on the Adjustments tab so minutes and reports stay right.</p></div>
  ${productsCard(D)}`;
}

// ---------- 7. Adjustments ----------
function adjustView(D) {
  const adj = D.ledger.filter(l => l.entry_type === 'adjustment' || /^(Pay adjustment|Pay deduction):/.test(l.description || '')).sort((a, b) => a.created_at < b.created_at ? 1 : -1);
  const interps = D.people.filter(p => (p.roles || []).includes('interpreter'));
  return `<h1>Adjustments</h1>
  <div class="card"><p class="muted small" style="margin-top:0">Corrections never edit or delete anything: each one is a new line with a reason and your name, so there's always a clear trail. Client adjustments go on that client's next invoice; pay adjustments go in the next pay run. To correct an invoice that's already been sent, either press <b>Void</b> on the Invoices tab and make it again, or add an adjustment here for the difference. Do one or the other, not both.</p>
    <div class="grid g3">
      <label class="small">Type<br><select id="ad-kind" data-change="ad-kind">${[['client_credit', 'Client: credit / discount'], ['client_charge', 'Client: extra charge'], ['pay_add', 'Interpreter: extra pay'], ['pay_deduct', 'Interpreter: deduction']].map(([k, l]) => `<option value="${k}" ${S.ui.adkind === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="small">Booking reference ${String(S.ui.adkind || 'client_credit').startsWith('client') ? '' : '<span class="muted">(optional)</span>'}<br><input id="ad-ref" placeholder="e.g. CBSL-B-1A2B3C"></label>
      ${String(S.ui.adkind || '').startsWith('pay') ? `<label class="small">Interpreter<br><select id="ad-person"><option value="">From the booking</option>${interps.map(p => `<option value="${p.id}">${esc(pname(D, p.id))}</option>`).join('')}</select></label>` : '<div></div>'}
      <label class="small">Amount (£, before VAT)<br><input id="ad-amount" type="number" step="0.01" min="0"></label>
      <label class="small">Date<br><input id="ad-date" type="date" value="${ymd(new Date())}"></label>
      <label class="small" style="grid-column:1/-1">Reason <span class="muted">(shown on the invoice or pay statement)</span><br><input id="ad-reason" style="width:100%" placeholder="e.g. Goodwill credit: interpreter arrived 20 minutes late"></label></div>
    <div style="margin-top:10px"><button data-act="ad-go">Add adjustment</button></div></div>
  <div class="card" style="margin-top:16px"><h2>History</h2>${adj.length ? `<table><tr><th>Date</th><th>What</th><th>Booking</th><th>Amount</th><th>Status</th><th>By</th></tr>${adj.map(l => `<tr><td class="small">${fdatey(l.entry_date)}</td><td class="small">${esc(l.description || '')}${l.person_id ? '<div class="muted">' + esc(pname(D, l.person_id)) + '</div>' : ''}</td><td class="small">${esc(l.booking_reference || '–')}</td><td>${(l.entry_type === 'adjustment' ? l.direction === 'credit' : l.direction === 'debit') ? '−' : '+'}${money(l.amount)}</td><td>${badge(l.status === 'posted' || l.status === 'pending' ? 'pending' : l.status)}</td><td class="small">${esc(l.created_by ? pname(D, l.created_by) : '')}</td></tr>`).join('')}</table>` : '<div class="empty">No adjustments yet.</div>'}</div>`;
}

// ---------- 8. Prices ----------
// live calculator (no redraw, so typing isn't interrupted)
function pcCalc(svcChanged) {
  const g = id => root.querySelector('#' + id), v = id => Number(g(id)?.value || 0);
  if (!g('pc-out')) return;
  const rc = stdRates(S.data), k = g('pc-svc').value;
  if (svcChanged) g('pc-pay').value = (rc.interpreter_hourly || {})[k] ?? '';
  const n = Math.max(1, v('pc-n')), mins = Math.max(v('pc-h') * 60, Number((rc.minimum_minutes || {})[k] || 0));
  const rnd = Math.max(1, Number(rc.rounding_minutes || 1)), billH = Math.ceil(mins / rnd) * rnd / 60;
  const cost = n * (v('pc-pay') * billH + v('pc-mi') * Number(rc.mileage_rate_pay || 0)) + v('pc-oth');
  const m = Math.min(95, Math.max(0, v('pc-m'))) / 100, price = cost / (1 - m), vat = Number(S.data.cfg.finance?.vat_rate || 0);
  const card = n * (Number((rc.client_hourly || {})[k] || 0) * billH + v('pc-mi') * Number(rc.mileage_rate_client || 0)) + (rc.expenses_recharged !== false ? v('pc-oth') : 0);
  const cm = card ? Math.round(100 * (card - cost) / card) : null;
  if (!billH) { g('pc-out').innerHTML = ''; return; }
  g('pc-out').innerHTML = `<div class="tiles" style="margin:0">
    ${tile('Cost', gbp(cost.toFixed(2)), n + ' × ' + hmin(billH * 60) + ' billed')}
    ${tile('Price at ' + Math.round(m * 100) + '% margin', gbp(price.toFixed(2)), gbp((price / billH / n).toFixed(2)) + '/hr per interpreter · ' + gbp((price * (1 + vat / 100)).toFixed(2)) + ' inc VAT', 'g')}
    ${tile('Standard card price', gbp(card.toFixed(2)), cm == null ? '' : cm + '% margin', cm == null ? '' : cm < 15 ? 'r' : cm < 25 ? 'a' : '')}</div>`;
}
// today's Standard customer card and Standard pay card, in the shape the calculator uses
function stdRates(D) {
  const cur = kind => { const c = (D.cards || []).find(x => x.kind === kind && x.is_standard); return c ? curVersion(D, c.id)?.prices || {} : {}; };
  const cp = cur('customer'), pp = cur('professional'), S3 = ['onsite', 'remote', 'on_demand'], L = (pr, k) => (pr.lines || {})['interpreter.' + k] || {};
  return { ...(D.cfg.rate_card || {}), client_hourly: Object.fromEntries(S3.map(k => [k, L(cp, k).hourly])), interpreter_hourly: Object.fromEntries(S3.map(k => [k, L(pp, k).hourly])),
    minimum_minutes: Object.fromEntries(S3.map(k => [k, L(cp, k).min_minutes])), rounding_minutes: cp.rounding_minutes, mileage_rate_client: cp.mileage_rate, mileage_rate_pay: pp.mileage_rate, expenses_recharged: cp.expenses_recharged };
}
function productsCard(D) {
  const P = D.cfg.products || {};
  const n = (id, v, step = 'any') => `<input id="${id}" type="number" step="${step}" min="0" value="${esc(v ?? '')}" style="width:100px">`;
  return `<div class="card" style="margin-top:16px"><h2>Minutes packs and Home plans</h2>
    <table><tr><th>Product</th><th>Type</th><th>Price (£)</th><th>Minutes</th><th>Unused minutes roll over</th></tr>
    ${Object.entries(P).map(([k, p]) => `<tr><td><b>${esc(p.label)}</b><div class="muted small">${esc(k)}</div></td><td class="small">${p.kind === 'plan' ? 'Monthly plan' : 'One-off pack'}</td><td>${n('pr-price-' + k, p.price, '0.01')}</td><td>${n('pr-min-' + k, p.minutes, '1')}${p.kind === 'plan' && p.minutes == null ? '<div class="small" style="color:#9b1f1f">Not set yet</div>' : ''}</td><td>${p.kind === 'plan' ? `<input type="checkbox" id="pr-roll-${k}" ${p.rollover ? 'checked' : ''}>` : '–'}</td></tr>`).join('')}</table>
    <div style="margin-top:12px"><button data-act="pr-save">Save products</button> <button class="sec" data-act="pr-sync">Sync to CRM</button> <span class="muted small">Saving updates the website straight away and the CRM product prices (used by the payment links). If you change a Home plan price, check existing subscriptions in the CRM (Payments → Subscriptions): they may stay on the old price.</span></div></div>`;
}
function calculatorCard(D) {
  const rc = { ...stdRates(D), ...(D.cfg.rate_card || {}), client_hourly: stdRates(D).client_hourly, interpreter_hourly: stdRates(D).interpreter_hourly }, S3 = ['onsite', 'remote', 'on_demand'];
  return `<div class="card" style="margin-top:16px"><h2>Pricing calculator</h2>
    <p class="muted small" style="margin-top:0">Work out a quote or test a new rate. Price = cost ÷ (1 − margin). Nothing here is saved.</p>
    <div class="grid g3">
      <label class="small">Service<br><select id="pc-svc">${S3.map(k => `<option value="${k}">${svc(k)}</option>`).join('')}</select></label>
      <label class="small">Hours<br><input id="pc-h" type="number" min="0" step="0.25" value="2"></label>
      <label class="small">Interpreters<br><input id="pc-n" type="number" min="1" step="1" value="1"></label>
      <label class="small">Interpreter pay (£/hour)<br><input id="pc-pay" type="number" min="0" step="0.01" value="${esc((rc.interpreter_hourly || {}).onsite ?? '')}"></label>
      <label class="small">Miles (each interpreter)<br><input id="pc-mi" type="number" min="0" step="1" value="0"></label>
      <label class="small">Other costs (£)<br><input id="pc-oth" type="number" min="0" step="0.01" value="0"></label>
      <label class="small">Target margin (%)<br><input id="pc-m" type="number" min="0" max="95" step="1" value="30"></label></div>
    <div id="pc-out" style="margin-top:12px"></div>
    <h3 style="margin:16px 0 6px;font-size:14px">Margins on the Standard card</h3>
    <table><tr><th>Service</th><th>Client £/hr</th><th>Pay £/hr</th><th>Margin</th></tr>${S3.map(k => { const c = Number((rc.client_hourly || {})[k] || 0), pp = Number((rc.interpreter_hourly || {})[k] || 0); const m = c ? Math.round(100 * (c - pp) / c) : null; return `<tr><td>${svc(k)}</td><td>${gbp(c)}</td><td>${gbp(pp)}</td><td><span class="b ${m == null ? '' : m < 15 ? 'r' : m < 25 ? 'a' : 'g'}">${m == null ? '–' : m + '%'}</span></td></tr>`; }).join('')}</table></div>`;
}
function pricesView(D) {
  const rc = { ...stdRates(D), ...(D.cfg.rate_card || {}), client_hourly: stdRates(D).client_hourly, interpreter_hourly: stdRates(D).interpreter_hourly }, P = D.cfg.products || {}, S3 = ['onsite', 'remote', 'on_demand'];
  const n = (id, v, step = 'any') => `<input id="${id}" type="number" step="${step}" min="0" value="${esc(v ?? '')}" style="width:100px">`;
  return `<h1>Timesheet rules</h1>
  <div class="card"><h2>Charge-out rates and pay rates</h2><p style="margin:0">Customer prices and professional pay now live in <b>Rate cards &amp; pay</b>: one card per customer category (Standard, Access to Work, Education, TLS…), half and full days, appointments, per-minute rates, premiums and future-dated changes. <button class="sm sec" data-act="ftab" data-t="cards">Open rate cards</button></p></div>
  <div class="card" style="margin-top:16px"><h2>Timesheet rules</h2>
    <div class="grid g3">
      <label class="small">Auto-confirm timesheets after (hours)<br>${n('rc-auto', rc.auto_confirm_hours, '1')}</label>
      <label class="small">Flag funding as low below (share left, 0–1)<br>${n('rc-low', rc.low_funding_share, '0.05')}</label>
      <label class="small"><input type="checkbox" id="rc-conf" ${rc.client_confirmation_required ? 'checked' : ''}> Client must confirm timesheets</label></div>
    <div style="margin-top:12px"><button data-act="rc-save">Save timesheet rules</button></div></div>
  <div class="card" style="margin-top:16px"><h2>Change history</h2>${D.history.length ? `<table>${D.history.map(h => `<tr><td class="small">${new Date(h.changed_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td class="small"><b>${esc({ rate_card: 'Timesheet rules', products: 'Products', finance: 'Finance settings', kpi_targets: 'KPI targets' }[h.key] || h.key.replace(/^rate_card:/, 'Rate card: ').replace(/^award_letter:/, 'Award letter: '))}</b></td><td class="small">${esc(h.changed_by ? pname(D, h.changed_by) : 'System')}</td><td class="small muted">${esc(diffText(h.old_value, h.new_value))}</td></tr>`).join('')}</table>` : '<div class="empty">No changes recorded yet.</div>'}</div>`;
}
function diffText(a, b, pre = '') {
  if (!a) return 'first saved';
  const out = [];
  for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
    const x = (a || {})[k], y = (b || {})[k];
    if (x && y && typeof x === 'object' && typeof y === 'object') { const d = diffText(x, y, pre + k + '.'); if (d && d !== 'no change') out.push(d); }
    else if (JSON.stringify(x) !== JSON.stringify(y) && !['version', 'last_monthly_run', 'crm_product_id', 'crm_price_id'].includes(k)) out.push(`${pre}${k}: ${x ?? '–'} → ${y ?? '–'}`);
  }
  return out.join('; ') || 'no change';
}

// ---------- 9. Exports ----------
function exportsView(D) {
  const lm = lastMonth(), from = S.ui.xfrom || monthStart(lm), to = S.ui.xto || monthEnd(lm);
  return `<h1>Exports</h1><div class="card">
    <div class="row" style="gap:12px;flex-wrap:wrap;align-items:flex-end"><label class="small">From <input type="date" id="x-from" value="${from}" data-change="x-from"></label><label class="small">To <input type="date" id="x-to" value="${to}" data-change="x-to"></label></div>
    <div class="grid g2" style="margin-top:14px">
      <div><button data-act="x-summary">Month-end summary</button><p class="muted small">One page: revenue, costs, margin, invoices issued, cash in, pay runs and what's outstanding. Print or save as PDF.</p></div>
      <div><button data-act="x-vat">VAT summary</button><p class="muted small">VAT on client invoices issued in the period, and VAT on self-billed invoices for VAT-registered interpreters.</p></div>
      <div><button class="sec" data-act="x-ledger">Ledger CSV</button><p class="muted small">Every charge, pay line, payment and adjustment in the period.</p></div>
      <div><button class="sec" data-act="x-inv">Invoices CSV</button> <button class="sec" data-act="x-sb">Self-billed invoices CSV</button><p class="muted small">Sales invoices already reach Xero through the CRM. Pay runs have their own Xero bills file on the Interpreter pay tab.</p></div>
    </div></div>`;
}
function rangeData(D, a, z) {
  const inR = d => d && d.slice(0, 10) >= a && d.slice(0, 10) <= z;
  const L = D.ledger.filter(l => inR(l.entry_date) && l.status !== 'void');
  const revenue = L.filter(l => ['charge', 'adjustment'].includes(l.entry_type)).reduce((s, l) => s + (l.direction === 'credit' ? -1 : 1) * Number(l.amount), 0);
  const cost = L.filter(l => l.entry_type === 'interpreter_payout').reduce((s, l) => s + (l.direction === 'debit' ? -1 : 1) * Number(l.amount), 0);
  const inv = D.invoices.filter(i => i.status !== 'void' && inR(i.issue_date));
  const paid = D.invoices.filter(i => inR(i.paid_at));
  const packs = D.events.filter(e => e.outcome === 'ok' && inR(e.received_at));
  const st = D.statements.filter(s => s.status !== 'draft' && inR(s.issued_at));
  return { L, revenue, cost, inv, paid, packs, st };
}

// ---------- Settings ----------
function settingsView(D) {
  const f = FIN();
  return `<h1>Finance settings</h1><div class="card"><div class="grid g2">
    <label class="small">VAT on client invoices (%)<br><input id="fs-vat" type="number" min="0" step="0.5" value="${esc(f.vat_rate ?? 20)}"></label>
    <label class="small">Payment terms (days)<br><input id="fs-terms" type="number" min="0" value="${esc(f.payment_terms_days ?? 30)}"></label>
    <label class="small">VAT on self-billed invoices for VAT-registered interpreters (%)<br><input id="fs-sbvat" type="number" min="0" step="0.5" value="${esc(f.self_bill_vat_rate ?? 20)}"></label>
    <label class="small">CRM user ID for sending invoices <span class="muted">(Settings → My staff in the CRM)</span><br><input id="fs-user" value="${esc(f.crm_user_id || '')}" placeholder="Leave blank to send from the CRM by hand"></label>
    <label class="small" style="grid-column:1/-1">Note printed on every invoice<br><input id="fs-note" style="width:100%" value="${esc(f.invoice_note || '')}"></label>
    <label class="small"><input type="checkbox" id="fs-auto" ${f.auto_invoices ? 'checked' : ''}> Create last month's draft invoices automatically on the 1st (7am)</label>
    <label class="small">Email the summary to <span class="muted">(comma-separated)</span><br><input id="fs-notify" style="width:100%" value="${esc((f.notify_emails || []).join(', '))}"></label>
    <label class="small">Funding renewal reminders (days before the end)<br><input id="fs-remind" value="${esc(((D.cfg.funding_rules || {}).reminder_days || [90, 60, 30]).join(', '))}" style="width:120px"></label>
    <label class="small"><input type="checkbox" id="fs-block" ${(D.cfg.funding_rules || {}).block_over_reservation !== false ? 'checked' : ''}> Stop clients booking more than their funding has free</label>
    <label class="small" style="grid-column:1/-1">Bank holidays (for bank holiday premiums; YYYY-MM-DD, comma-separated — check against gov.uk/bank-holidays)<br><textarea id="fs-hols" rows="2" style="width:100%">${esc((D.cfg.bank_holidays || []).join(', '))}</textarea></label>
    <label class="small">Target margin for bookings (%)<br><input id="fs-minm" type="number" min="0" max="90" step="1" value="${esc(f.min_margin_pct ?? 20)}" style="width:90px"> <span class="muted">below this the Bookings page flags it</span></label>
    <label class="small" style="grid-column:1/-1">Bank details shown to clients <span class="muted">(leave blank to hide)</span><br><textarea id="fs-bank" rows="3" style="width:100%" placeholder="ClickBSL Ltd · sort code 00-00-00 · account 00000000">${esc(f.bank_details || '')}</textarea></label>
    <label class="small" style="grid-column:1/-1">Online payment link <span class="muted">(open any sent invoice in the CRM, copy its link, and replace the invoice id with {id}. Leave blank to hide the Pay button.)</span><br><input id="fs-paylink" style="width:100%" value="${esc(f.pay_link_template || '')}" placeholder="https://…/invoice/{id}"></label></div>
    <div style="margin-top:12px"><button data-act="fs-save">Save settings</button></div>
    <p class="muted small">Check the VAT rate with your accountant. It's applied to new invoices only. Interpreters' VAT numbers are set on the Bookings page (Edit interpreter).</p></div>`;
}

async function fn(body) {
  const { data, error } = await sb.functions.invoke('finance-crm', { body });
  if (error) { let m = error.message; try { const j = await error.context.json(); m = j.error || m; } catch (_) { /* keep */ } throw new Error(m); }
  if (data && data.error) throw new Error(data.error);
  return data;
}


// ---------- 8b. Rate cards & professional pay ----------
const LINES = [['interpreter.onsite', 'Interpreter · in person'], ['interpreter.remote', 'Interpreter · remote'], ['interpreter.on_demand', 'Interpreter · on demand'],
  ['csw.onsite', 'CSW · in person'], ['csw.remote', 'CSW · remote'], ['csw.on_demand', 'CSW · on demand'],
  ['note_taker.onsite', 'Note-taker · in person'], ['note_taker.remote', 'Note-taker · remote']];
const LCOLS = [['hourly', '£/hour'], ['half_day', 'Half day £'], ['full_day', 'Full day £'], ['appointment', 'Appointment £'], ['per_minute', '£/minute'], ['min_minutes', 'Min. minutes']];
const FUNDS = [['atw', 'Access to Work'], ['employer', 'Employer'], ['public_body', 'Public body'], ['self_pay', 'Self-pay'], ['minutes', 'Minutes'], ['subscription', 'Subscription']];
const todayS = () => ymd(new Date());
const curVersion = (D, id) => (D.versions || []).filter(v => v.card_id === id && v.effective_from <= todayS())[0] || null;
const nextVersion = (D, id) => (D.versions || []).filter(v => v.card_id === id && v.effective_from > todayS()).slice(-1)[0] || null;
const cardName = (D, id) => (D.cards.find(c => c.id === id) || {}).name || '';
function cardUse(D, c) {
  if (c.kind === 'professional') return D.people.filter(p => p.pay_card_id === c.id).length + (c.is_standard ? ' + everyone else' : '');
  const n = D.orgs.filter(o => o.rate_card_id === c.id).length + D.funding.filter(f => f.rate_card_id === c.id).length + D.people.filter(p => p.rate_card_id === c.id).length;
  return n + (c.default_for.length ? ' + ' + c.default_for.map(f => (FUNDS.find(x => x[0] === f) || [f, f])[1]).join(', ') + ' bookings' : '') + (c.is_standard ? ' + everyone else' : '');
}
const ST = { active: 'g', draft: 'a', archived: '' };
function cardsView(D) {
  const sel = D.cards.find(c => c.id === S.ui.card);
  const list = kind => `<table><tr><th>Card</th><th>Status</th><th>Used by</th><th>Prices from</th><th></th></tr>${D.cards.filter(c => c.kind === kind).map(c => { const v = curVersion(D, c.id), nx = nextVersion(D, c.id); return `<tr${sel && sel.id === c.id ? ' style="background:#f4f1fb"' : ''}><td><b>${esc(c.name)}</b>${c.is_standard ? ' <span class="b">Standard</span>' : ''}<div class="muted small">${esc(c.category || '')}</div></td>
      <td><span class="b ${ST[c.status]}">${c.status === 'draft' ? 'Draft – not used' : c.status === 'active' ? 'Active' : 'Archived'}</span></td><td class="small">${esc(cardUse(D, c))}</td>
      <td class="small">${v ? fdatey(v.effective_from) : nx ? '<span class="muted">starts ' + fdatey(nx.effective_from) + '</span>' : '–'}${v && nx ? '<div class="muted">new prices ' + fdatey(nx.effective_from) + '</div>' : ''}</td>
      <td style="text-align:right"><button class="sm sec" data-act="card-open" data-id="${c.id}">Open</button></td></tr>`; }).join('')}</table>`;
  return `<h1>Rate cards &amp; pay</h1>
  <p class="muted" style="margin-top:-6px">Customers are charged from their card; professionals are paid from theirs. A confirmed booking keeps the card and prices it was agreed at. Draft cards are never used until you make them active.</p>
  <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(680px,1fr))">
    <div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Customer rate cards</h2><button class="sm" data-act="card-new" data-kind="customer">New card</button></div>${list('customer')}</div>
    <div class="card"><div class="row" style="justify-content:space-between"><h2 style="margin:0">Professional pay cards</h2><button class="sm" data-act="card-new" data-kind="professional">New card</button></div>${list('professional')}
      <p class="muted small">Employed interpreters are costed from an internal-cost card: it counts against margin but is never paid out or self-billed.</p></div></div>
  ${sel ? cardEditor(D, sel) : ''}
  ${assignView(D)}
  ${importView(D)}
  ${calculatorCard(D)}`;
}
function cardEditor(D, c) {
  const v = nextVersion(D, c.id) || curVersion(D, c.id) || (D.versions || []).find(x => x.card_id === c.id) || { prices: {} }, pr = v.prices || {}, L = pr.lines || {};
  const n = (id, val, step = 'any', w = 84) => `<input id="${id}" type="number" step="${step}" min="0" value="${esc(val ?? '')}" style="width:${w}px">`;
  const hist = (D.versions || []).filter(x => x.card_id === c.id);
  const isCust = c.kind === 'customer';
  return `<div class="card" style="margin-top:16px;border-top:3px solid #6b3fa0"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(c.name)}</h2><button class="sm sec" data-act="card-close">Close</button></div>
    <div class="grid g3" style="margin-top:10px">
      <label class="small">Name<br><input id="cd-name" value="${esc(c.name)}" style="width:100%"></label>
      <label class="small">Category<br><input id="cd-cat" value="${esc(c.category || '')}" style="width:100%"></label>
      <label class="small">Status<br><select id="cd-status">${['draft', 'active', 'archived'].map(x => `<option value="${x}" ${c.status === x ? 'selected' : ''} ${c.is_standard && x !== 'active' ? 'disabled' : ''}>${{ draft: 'Draft (not used)', active: 'Active', archived: 'Archived' }[x]}</option>`).join('')}</select></label></div>
    ${isCust ? `<div class="small" style="margin-top:8px">Use by default for bookings funded by: ${FUNDS.map(([k, l]) => `<label style="margin-right:10px"><input type="checkbox" class="cd-def" value="${k}" ${c.default_for.includes(k) ? 'checked' : ''}> ${l}</label>`).join('')}</div>` : ''}
    <label class="small" style="display:block;margin-top:8px">Notes<br><textarea id="cd-notes" rows="2" style="width:100%">${esc(c.notes || '')}</textarea></label>
    <div style="margin-top:8px"><button class="sm" data-act="card-save" data-id="${c.id}">Save details</button>
      <span style="margin-left:14px" class="small">Copy as <input id="cd-copy" placeholder="e.g. Bespoke – Northfield Trust" style="width:220px"> <button class="sm sec" data-act="card-dup" data-id="${c.id}">Duplicate</button></span></div>

    <h3 style="margin:18px 0 6px;font-size:15px">${isCust ? 'Prices' : 'Pay'} ${v.effective_from ? '<span class="muted small">(showing the version from ' + fdatey(v.effective_from) + ')</span>' : ''}</h3>
    <div class="tscroll wide"><table><tr><th></th>${LCOLS.map(([, l]) => `<th class="small">${l}</th>`).join('')}</tr>
      ${LINES.map(([k, l]) => `<tr><td class="small"><b>${l}</b></td>${LCOLS.map(([f]) => `<td>${n('cl-' + k.replace('.', '-') + '-' + f, (L[k] || {})[f], f === 'min_minutes' ? '1' : '0.01', 78)}</td>`).join('')}</tr>`).join('')}</table></div>
    <p class="muted small">Blank = not offered at that unit. CSW lines fall back to the interpreter line when empty; note-taker lines fall back to the CSW line, then the interpreter line. The system uses the cheapest of hourly and the half/full-day price that fits; appointments apply to ${esc((pr.appointment_types || ['medical']).join(', '))} bookings up to the appointment length; per-minute applies to remote and on-demand.</p>
    <div class="grid g3">
      <label class="small">Round up to (minutes)<br>${n('cg-rounding_minutes', pr.rounding_minutes, '1')}</label>
      <label class="small">Minimum booking, all lines (minutes)<br>${n('cg-min_minutes', pr.min_minutes, '1')}</label>
      <label class="small">Half day up to / full day up to (minutes)<br>${n('cg-half_day_minutes', pr.half_day_minutes ?? 240, '1', 70)} ${n('cg-full_day_minutes', pr.full_day_minutes ?? 480, '1', 70)}</label>
      <label class="small">Appointment up to (minutes)<br>${n('cg-appointment_minutes', pr.appointment_minutes ?? 120, '1')}</label>
      <label class="small">Appointment types<br><input id="cg-appointment_types" value="${esc((pr.appointment_types || ['medical']).join(', '))}" style="width:160px"></label>
      <label class="small">Working day (out-of-hours outside)<br><input id="cg-day_start" type="time" value="${esc(pr.day_start || '08:00')}"> – <input id="cg-day_end" type="time" value="${esc(pr.day_end || '18:00')}"></label>
      <label class="small">Out-of-hours premium %<br>${n('cg-out_of_hours_pct', pr.out_of_hours_pct, '1')}</label>
      <label class="small">Weekend premium %<br>${n('cg-weekend_pct', pr.weekend_pct, '1')}</label>
      <label class="small">Bank holiday premium %<br>${n('cg-bank_holiday_pct', pr.bank_holiday_pct, '1')}</label>
      ${isCust ? `<label class="small">Urgent premium % / within hours<br>${n('cg-urgent_pct', pr.urgent_pct, '1', 60)} ${n('cg-urgent_hours', pr.urgent_hours ?? 48, '1', 60)}</label>
      <label class="small">Co-worked jobs: each interpreter at %<br>${n('cg-coworker_pct', pr.coworker_pct ?? 100, '1')}</label>
      <label class="small">Contract discount %<br>${n('cg-discount_pct', pr.discount_pct, '0.5')}</label>` : ''}
      <label class="small">Mileage £/mile<br>${n('cg-mileage_rate', pr.mileage_rate, '0.01')}</label>
      <label class="small">Travel time £/hour<br>${n('cg-travel_hourly', pr.travel_hourly, '0.01')}</label>
      <label class="small"><input type="checkbox" id="cg-travel" ${(isCust ? pr.travel_time_charged : pr.travel_time_paid) ? 'checked' : ''}> ${isCust ? 'Charge' : 'Pay'} travel time</label>
      ${isCust ? `<label class="small"><input type="checkbox" id="cg-expenses_recharged" ${pr.expenses_recharged !== false ? 'checked' : ''}> Recharge expenses</label>
      <label class="small">Late cancellation: share charged / within hours<br>${n('cg-late_cancel_share', pr.late_cancel_share ?? 1, '0.05', 60)} ${n('cg-late_cancel_hours', pr.late_cancel_hours ?? 48, '1', 60)}</label>` :
      `<label class="small">Late cancellation: share paid<br>${n('cg-cancel_share', pr.cancel_share ?? 1, '0.05')}</label>`}
      <label class="small">VAT<br><select id="cg-vat">${['standard', 'exempt', 'to confirm'].map(x => `<option ${(pr.vat || 'standard') === x ? 'selected' : ''}>${x}</option>`).join('')}</select></label></div>
    <div class="row" style="margin-top:12px;gap:10px;align-items:end">
      <label class="small">New prices apply to sessions from<br><input id="cv-from" type="date" value="${todayS()}"></label>
      <label class="small" style="flex:1">What changed (for the history)<br><input id="cv-note" style="width:100%" placeholder="e.g. 2027 ATW uplift"></label>
      <button data-act="card-version" data-id="${c.id}">Save as new version</button></div>
    <p class="muted small">Confirmed bookings keep the version they were agreed at. Use a future date to schedule a price change.</p>
    <h3 style="margin:14px 0 6px;font-size:14px">Versions</h3>
    <table>${hist.map(h => `<tr><td class="small"><b>From ${fdatey(h.effective_from)}</b>${h.effective_from > todayS() ? ' <span class="b a">scheduled</span>' : curVersion(D, c.id)?.id === h.id ? ' <span class="b g">in force</span>' : ''}</td><td class="small">${esc(h.note || '')}</td><td class="small muted">${esc(h.created_by ? pname(D, h.created_by) : 'Setup')} · ${new Date(h.created_at).toLocaleDateString('en-GB')}</td></tr>`).join('') || '<tr><td class="muted">No prices yet.</td></tr>'}</table>
  </div>`;
}
function assignView(D) {
  const cc = D.cards.filter(c => c.kind === 'customer' && c.status !== 'archived'), pc = D.cards.filter(c => c.kind === 'professional' && c.status !== 'archived');
  const opt = (cards, cur, none) => `<option value="">${none}</option>` + cards.map(c => `<option value="${c.id}" ${cur === c.id ? 'selected' : ''}>${esc(c.name)}${c.status === 'draft' ? ' (draft)' : ''}</option>`).join('');
  const pros = D.people.filter(p => (p.roles || []).includes('interpreter'));
  const clients = D.people.filter(p => (p.roles || []).some(r => ['client', 'booker'].includes(r)) && !p.organisation_id);
  return `<div class="grid" style="margin-top:16px;grid-template-columns:repeat(auto-fit,minmax(680px,1fr))">
    <div class="card"><h2>Who is charged on which card</h2>
      <p class="muted small" style="margin-top:0">Order used: funding account → organisation → client → card for that funding type → Standard.</p>
      <h3 style="font-size:14px;margin:8px 0 4px">Organisations</h3>
      ${D.orgs.length ? `<table>${D.orgs.map(o => `<tr><td>${esc(o.name)}</td><td style="text-align:right"><select class="as-sel" data-kind="org" data-id="${o.id}">${opt(cc, o.rate_card_id, 'Default')}</select></td></tr>`).join('')}</table>` : '<div class="empty">No organisations yet.</div>'}
      <h3 style="font-size:14px;margin:12px 0 4px">Funding accounts</h3>
      ${D.funding.length ? `<table>${D.funding.filter(f => f.status !== 'expired').map(f => `<tr><td>${esc(f.reference)}<div class="muted small">${esc(f.holder_name || '')} · ${esc(f.funding_type)}${f.hourly_rate ? ' · approved £' + f.hourly_rate + '/hr' : ''}</div></td><td style="text-align:right"><select class="as-sel" data-kind="fund" data-id="${f.id}">${opt(cc, f.rate_card_id, 'Default')}</select></td></tr>`).join('')}</table>` : '<div class="empty">No funding accounts.</div>'}
      <h3 style="font-size:14px;margin:12px 0 4px">Individual clients</h3>
      ${clients.length ? `<table>${clients.map(p => `<tr><td>${esc(pname(D, p.id))}<div class="muted small">${esc(p.email || '')}</div></td><td style="text-align:right"><select class="as-sel" data-kind="person" data-id="${p.id}">${opt(cc, p.rate_card_id, 'Default')}</select></td></tr>`).join('')}</table>` : '<div class="empty">No clients.</div>'}
      <div style="margin-top:10px"><button class="sm" data-act="as-save">Save customer cards</button></div></div>
    <div class="card"><h2>Professional pay profiles</h2>
      <p class="muted small" style="margin-top:0">Pay card, employed or freelance, and an optional agreed hourly rate that overrides the card's hourly lines.</p>
      ${pros.length ? `<div class="tscroll wide"><table><tr><th>Professional</th><th>Pay card</th><th>Type</th><th>Contracted hrs/week</th><th>Agreed £/hr</th><th>VAT</th><th>Self-billing</th></tr>${pros.map(p => `<tr><td>${esc(pname(D, p.id))}</td>
        <td><select class="pp-card" data-id="${p.id}">${opt(pc, p.pay_card_id, 'Standard')}</select></td>
        <td><select class="pp-emp" data-id="${p.id}"><option value="freelance" ${p.employment !== 'employed' ? 'selected' : ''}>Freelance</option><option value="employed" ${p.employment === 'employed' ? 'selected' : ''}>Employed</option></select></td>
        <td><input class="pp-hrs" data-id="${p.id}" type="number" step="0.5" min="0" value="${esc(p.contracted_hours_week ?? '')}" style="width:70px" title="Employed only"></td>
        <td><input class="pp-rate" data-id="${p.id}" type="number" step="0.01" min="0" value="${esc(p.hourly_rate ?? '')}" style="width:80px"></td>
        <td class="small">${p.vat_number ? esc(p.vat_number) : '<span class="muted">not registered</span>'}</td><td class="small">${p.self_bill_agreed_at ? '<span class="b g">Agreed</span>' : '<span class="b a">Not yet</span>'}</td></tr>`).join('')}</table></div>
      <div style="margin-top:10px"><button class="sm" data-act="pp-save">Save pay profiles</button></div>` : '<div class="empty">No professionals yet.</div>'}</div></div>`;
}

// ---------- 8c. Import rates (e.g. Sabrina's PSIM export) ----------
const IMP_UNITS = ['hourly', 'half_day', 'full_day', 'appointment', 'per_minute', 'min_minutes'];
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  const head = (rows.shift() || []).map(h => h.trim().toLowerCase().replace(/\s+/g, '_'));
  return rows.filter(r => r.some(c => c.trim() !== '')).map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()])));
}
function impCheck(rows) {
  const out = [], bad = [];
  rows.forEach((r, i) => {
    const line = (r.line || '').toLowerCase().replace(/\s+/g, ''), unit = (r.unit || '').toLowerCase().replace(/[\s-]+/g, '_'), amt = Number(String(r.amount || '').replace(/[£,]/g, ''));
    const kind = (r.kind || 'customer').toLowerCase().startsWith('p') ? 'professional' : 'customer';
    const why = !r.card ? 'no card name' : !LINES.some(([k]) => k === line) ? 'line must be one of ' + LINES.map(x => x[0]).join(', ') : !IMP_UNITS.includes(unit) ? 'unit must be one of ' + IMP_UNITS.join(', ') : !(amt >= 0) || r.amount === '' ? 'amount missing' : (r.effective_from && !/^\d{4}-\d{2}-\d{2}$/.test(r.effective_from)) ? 'date must be YYYY-MM-DD' : '';
    if (why) bad.push(`Row ${i + 2}: ${why}`); else out.push({ card: r.card, kind, category: r.category || null, line, unit, amount: amt, from: r.effective_from || todayS() });
  });
  return { out, bad };
}
function importView(D) {
  const I = S.ui.imp;
  const groups = I ? Object.values(I.out.reduce((g, r) => { const k = r.kind + '|' + r.card + '|' + r.from; (g[k] = g[k] || { card: r.card, kind: r.kind, category: r.category, from: r.from, n: 0 }).n++; return g; }, {})) : [];
  return `<div class="card" style="margin-top:16px"><h2>Import rates from a spreadsheet</h2>
    <p class="muted small" style="margin-top:0">For bringing over existing rates (for example Sabrina's PSIM export). Save it as CSV with the columns <b>card, kind, line, unit, amount</b> and optionally <b>category, effective_from</b>. Cards that don't exist yet are created as drafts; existing cards get a new version. Nothing becomes active until you switch the card on.</p>
    <div class="row" style="gap:10px"><input type="file" accept=".csv,text/csv" data-change="imp-file"> <button class="sm sec" data-act="imp-template">Download template</button></div>
    ${I ? `${I.bad.length ? `<div class="msg small" style="margin-top:10px"><b>${I.bad.length} row${I.bad.length === 1 ? '' : 's'} can't be used:</b><br>${I.bad.slice(0, 8).map(esc).join('<br>')}${I.bad.length > 8 ? '<br>…' : ''}</div>` : ''}
      ${groups.length ? `<table style="margin-top:10px"><tr><th>Card</th><th>Type</th><th>Prices from</th><th>Prices</th><th>Result</th></tr>${groups.map(g => { const ex = D.cards.find(c => c.name.toLowerCase() === g.card.toLowerCase() && c.kind === g.kind); return `<tr><td><b>${esc(g.card)}</b></td><td class="small">${g.kind === 'customer' ? 'Customer' : 'Professional pay'}</td><td class="small">${fdatey(g.from)}</td><td>${g.n}</td><td class="small">${ex ? 'new version of existing card' + (ex.status === 'active' ? ' <b>(active: prices apply from that date)</b>' : '') : 'new draft card'}</td></tr>`; }).join('')}</table>
      <div style="margin-top:10px"><button class="sm" data-act="imp-go">Import ${I.out.length} price${I.out.length === 1 ? '' : 's'}</button> <button class="sm sec" data-act="imp-clear">Cancel</button></div>` : ''}` : ''}
  </div>`;
}

async function ACT(act, t) {
  const D = S.data;
  if (act === 'ftab') { S.ui.ftab = t.dataset.t; return draw(); }
  if (act.startsWith('ied-')) return iedAct(act, t, D);
  if (act.startsWith('ltr-')) return ltrAct(act, t, D);
  if (act === 'imp-file') {
    const f = t.files && t.files[0]; if (!f) return;
    if (f.size > 2e6) return flash('That file is too big (2 MB max).', true);
    const rows = parseCsv(await f.text());
    if (!rows.length) return flash('No rows found. Is the first line the column names?', true);
    S.ui.imp = impCheck(rows); return draw();
  }
  if (act === 'imp-clear') { S.ui.imp = null; return draw(); }
  if (act === 'imp-template') {
    const rows = [['card', 'kind', 'category', 'line', 'unit', 'amount', 'effective_from']];
    for (const c of D.cards) { const v = curVersion(D, c.id) || nextVersion(D, c.id); if (!v) continue;
      for (const [k, o] of Object.entries(v.prices.lines || {})) for (const [u, a] of Object.entries(o)) if (IMP_UNITS.includes(u)) rows.push([c.name, c.kind, c.category || '', k, u, a, v.effective_from]); }
    return csv('clickbsl-rate-cards.csv', rows);
  }
  if (act === 'imp-go') {
    const I = S.ui.imp; if (!I || !I.out.length) return;
    const groups = {}; I.out.forEach(r => { const k = r.kind + '|' + r.card.toLowerCase() + '|' + r.from; (groups[k] = groups[k] || []).push(r); });
    let made = 0, vers = 0;
    for (const rs of Object.values(groups)) {
      const r0 = rs[0];
      let card = D.cards.find(c => c.name.toLowerCase() === r0.card.toLowerCase() && c.kind === r0.kind);
      if (!card) { const { data, error } = await sb.from('rate_cards').insert({ name: r0.card, kind: r0.kind, category: r0.category, status: 'draft', notes: 'Imported ' + todayS() }).select().single(); if (error || !data) return flash(error ? error.message : 'Could not create ' + r0.card, true); card = data; D.cards.push(card); made++; }
      const base = JSON.parse(JSON.stringify((curVersion(D, card.id) || nextVersion(D, card.id) || {}).prices || { rounding_minutes: 15 }));
      base.lines = base.lines || {};
      rs.forEach(r => { base.lines[r.line] = { ...(base.lines[r.line] || {}), [r.unit]: r.amount }; });
      const { error } = await sb.from('rate_card_versions').insert({ card_id: card.id, effective_from: r0.from, prices: base, note: 'Imported from spreadsheet' });
      if (error) return flash(error.message, true); vers++;
    }
    S.ui.imp = null; await load(); return flash(`Imported: ${made} new draft card${made === 1 ? '' : 's'}, ${vers} price version${vers === 1 ? '' : 's'}. Check them, then make them active.`);
  }
  if (act === 'card-open') { S.ui.card = t.dataset.id; draw(); return setTimeout(() => root.querySelector('#cd-name')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50); }
  if (act === 'card-close') { S.ui.card = null; return draw(); }
  if (act === 'card-new' || act === 'card-dup') {
    const src = act === 'card-dup' ? D.cards.find(c => c.id === t.dataset.id) : null;
    const name = act === 'card-dup' ? (root.querySelector('#cd-copy').value.trim() || src.name + ' (copy)') : (t.dataset.kind === 'customer' ? 'New customer card' : 'New pay card');
    const { data, error } = await sb.from('rate_cards').insert({ name, kind: src ? src.kind : t.dataset.kind, category: src ? src.category : null, status: 'draft', notes: src ? 'Copied from ' + src.name : null }).select().single();
    if (error || !data) return flash(error ? error.message : 'Could not create the card.', true);
    const base = src ? (curVersion(D, src.id) || nextVersion(D, src.id)) : null;
    if (base) { const r = await sb.from('rate_card_versions').insert({ card_id: data.id, effective_from: todayS(), prices: base.prices, note: 'Copied from ' + src.name }); if (r.error) return flash(r.error.message, true); }
    S.ui.card = data.id; await load(); return flash(src ? 'Copied. It starts as a draft: adjust the prices, then make it active.' : 'Card created as a draft. Add prices, then make it active.');
  }
  if (act === 'card-save') {
    const c = D.cards.find(x => x.id === t.dataset.id), g = id => root.querySelector('#' + id);
    const row = { name: g('cd-name').value.trim(), category: g('cd-cat').value.trim() || null, status: g('cd-status').value, notes: g('cd-notes').value.trim() || null };
    if (c.kind === 'customer') row.default_for = [...root.querySelectorAll('.cd-def:checked')].map(x => x.value);
    if (!row.name) return flash('Give the card a name.', true);
    if (row.status === 'active' && !(D.versions || []).some(v => v.card_id === c.id)) return flash('Add prices before making the card active.', true);
    if (row.status === 'active' && c.status !== 'active' && !confirm(`Make "${row.name}" active? From now on it prices ${c.kind === 'customer' ? 'every booking that uses it' : 'pay for everyone on it'} (confirmed bookings keep their agreed prices).`)) return;
    const { error } = await sb.from('rate_cards').update(row).eq('id', c.id);
    if (error) return flash(error.message, true);
    await load(); return flash('Card saved.');
  }
  if (act === 'card-version') {
    const c = D.cards.find(x => x.id === t.dataset.id), g = id => root.querySelector('#' + id), nv = id => { const x = g(id); return !x || x.value === '' ? null : Number(x.value); };
    const lines = {};
    for (const [k] of LINES) { const o = {}; for (const [f] of LCOLS) { const v = nv('cl-' + k.replace('.', '-') + '-' + f); if (v != null) o[f] = v; } if (Object.keys(o).length) lines[k] = o; }
    if (!Object.keys(lines).length) return flash('Add at least one price.', true);
    const pr = { lines };
    for (const f of ['rounding_minutes', 'min_minutes', 'half_day_minutes', 'full_day_minutes', 'appointment_minutes', 'out_of_hours_pct', 'weekend_pct', 'bank_holiday_pct', 'urgent_pct', 'urgent_hours', 'coworker_pct', 'discount_pct', 'mileage_rate', 'travel_hourly', 'late_cancel_share', 'late_cancel_hours', 'cancel_share']) { const v = nv('cg-' + f); if (v != null) pr[f] = v; }
    pr.appointment_types = g('cg-appointment_types').value.split(/[,\s]+/).map(x => x.trim().toLowerCase().replace(/ /g, '_')).filter(Boolean);
    pr.day_start = g('cg-day_start').value || '08:00'; pr.day_end = g('cg-day_end').value || '18:00';
    pr[c.kind === 'customer' ? 'travel_time_charged' : 'travel_time_paid'] = g('cg-travel').checked;
    if (c.kind === 'customer') pr.expenses_recharged = g('cg-expenses_recharged').checked;
    pr.vat = g('cg-vat').value;
    const from = g('cv-from').value;
    if (!from) return flash('Choose the date the prices start.', true);
    if (from < todayS() && !confirm('That date is in the past. Sessions on or after it that aren\'t confirmed or approved yet will use these prices. Carry on?')) return;
    const { error } = await sb.from('rate_card_versions').insert({ card_id: c.id, effective_from: from, prices: pr, note: g('cv-note').value.trim() || null });
    if (error) return flash(error.message, true);
    await load(); return flash(from > todayS() ? `Scheduled: new prices start ${fdatey(from)}.` : 'New prices saved.');
  }
  if (act === 'as-save') {
    const tbl = { org: 'organisations', fund: 'funding_accounts', person: 'people' }, cur = { org: D.orgs, fund: D.funding, person: D.people };
    let n = 0;
    for (const el of root.querySelectorAll('.as-sel')) {
      const k = el.dataset.kind, row = cur[k].find(x => x.id === el.dataset.id), v = el.value || null;
      if (!row || (row.rate_card_id || null) === v) continue;
      const { error } = await sb.from(tbl[k]).update({ rate_card_id: v }).eq('id', row.id);
      if (error) return flash(error.message, true); n++;
    }
    await load(); return flash(n ? `${n} change${n === 1 ? '' : 's'} saved. Bookings already confirmed keep their agreed prices.` : 'Nothing changed.');
  }
  if (act === 'pp-save') {
    let n = 0;
    for (const p of D.people.filter(x => (x.roles || []).includes('interpreter'))) {
      const card = root.querySelector(`.pp-card[data-id="${p.id}"]`).value || null, emp = root.querySelector(`.pp-emp[data-id="${p.id}"]`).value, rv = root.querySelector(`.pp-rate[data-id="${p.id}"]`).value;
      const rate = rv === '' ? null : Number(rv), hv = root.querySelector(`.pp-hrs[data-id="${p.id}"]`).value, hrs = hv === '' ? null : Number(hv);
      if ((p.pay_card_id || null) === card && (p.employment || 'freelance') === emp && (p.hourly_rate ?? null) === rate && (p.contracted_hours_week ?? null) === hrs) continue;
      const { error } = await sb.from('people').update({ pay_card_id: card, employment: emp, hourly_rate: rate, contracted_hours_week: hrs }).eq('id', p.id);
      if (error) return flash(error.message, true); n++;
    }
    await load(); return flash(n ? `${n} pay profile${n === 1 ? '' : 's'} saved. Applies to timesheets approved from now on.` : 'Nothing changed.');
  }

  if (act === 'fmonth') { S.ui.fmonth = t.value || thisMonth(); return draw(); }
  if (act === 'amonth') { S.ui.amonth = t.value || lastMonth(); return draw(); }
  if (act === 'rto') { S.ui.rto = t.value; return draw(); }
  if (act === 'rsel') { S.ui.rsel[t.dataset.k] = t.checked; return; }
  if (act === 'ifilter') { S.ui.ifilter = t.value; return draw(); }
  if (act === 'inv-view') { S.ui.ivopen = S.ui.ivopen === t.dataset.id ? null : t.dataset.id; return draw(); }
  if (act === 'pr-toggle') { S.ui.propen = S.ui.propen === t.dataset.id ? 'none' : t.dataset.id; return draw(); }

  if (act === 'inv-create') {
    const { to, groups } = readyGroups(D);
    const keys = groups.filter(x => x.payer.kind !== 'prepaid' && S.ui.rsel[x.payer.key] !== false).map(x => x.payer.key);
    if (!keys.length) return flash('Tick at least one payer.', true);
    const noMail = groups.filter(x => keys.includes(x.payer.key) && !x.payer.email);
    if (noMail.length) return flash(`Add an invoice email for ${noMail.map(x => x.payer.name).join(', ')} first (on their funding account or organisation), or untick them.`, true);
    t.disabled = true;
    const { data: ids, error } = await sb.rpc('create_invoices', { p_to: to, p_keys: keys });
    if (error) { t.disabled = false; return flash(error.message, true); }
    let ok = 0; const fails = [];
    for (const id of ids || []) { try { await fn({ action: 'push', invoice_id: id }); ok++; } catch (e) { fails.push(e.message); } }
    S.ui.ftab = 'invoices'; S.ui.ifilter = 'draft'; S.ui.rsel = {}; await load();
    return flash(fails.length ? `${ok} invoice${ok === 1 ? '' : 's'} created in the CRM. ${fails.length} couldn't be: ${fails[0]}. Use "Put in CRM" to retry.` : `${ok} draft invoice${ok === 1 ? '' : 's'} created in the CRM. Check them, then send.`, !!fails.length);
  }
  if (act === 'inv-push' || act === 'inv-send' || act === 'inv-refresh') {
    if (act === 'inv-send') {
      const i = D.invoices.find(x => x.id === t.dataset.id), c = handClash(D, i);
      if ((i.hand_made || i.edited_at || c.length) && !confirm(`${c.length ? c.join('\n') + '\n\n' : ''}Send this invoice for ${money(i.total)} to ${i.payer_email}? It can't be changed after this.`)) return;
    }
    t.disabled = true;
    try {
      const r = await fn(act === 'inv-refresh' ? { action: 'refresh' } : { action: act === 'inv-push' ? 'push' : 'send', invoice_id: t.dataset.id });
      await load();
      const mg = r && r.manager;
      return flash(act === 'inv-refresh' ? `Checked ${r.checked} invoice${r.checked === 1 ? '' : 's'}: ${r.changed} changed.` : act === 'inv-push' ? 'Invoice created in the CRM as a draft.'
        : 'Invoice sent.' + (mg && mg.notified ? ` Heads-up emailed to the manager (${mg.notified}).` : mg && mg.error ? ` The manager's heads-up didn't send: ${mg.error}` : ''), !!(mg && mg.error));
    } catch (e) { t.disabled = false; await load(); return flash(e.message, true); }
  }
  if (act === 'atw-run') {
    if (!confirm('Create Access to Work invoices now for every approved session up to yesterday? Nothing is sent to clients until you press Send.')) return;
    t.disabled = true;
    const { data: n, error } = await sb.rpc('run_atw_invoices');
    if (error) { t.disabled = false; return flash(error.message, true); }
    await load(); return flash(n ? `${n} Access to Work invoice${n === 1 ? '' : 's'} created. Check them below, then send.` : 'Nothing new to invoice for Access to Work.');
  }
  if (act === 'atw-form') { const i = D.invoices.find(x => x.id === t.dataset.id); return printDoc('Access to Work record ' + (i.invoice_number || i.payer_name), claimFormHtml(i)); }
  if (act === 'atw-mgr') {
    t.disabled = true;
    try { const r = await fn({ action: 'manager_headsup', invoice_id: t.dataset.id }); await load(); return flash(`Heads-up emailed to the manager (${r.notified}).`); }
    catch (e) { t.disabled = false; return flash(e.message, true); }
  }
  if (act === 'rem-tick') { S.ui.rem = S.ui.rem || {}; S.ui.rem[t.dataset.id] = t.checked; return draw(); }
  if (act === 'rem-go') {
    const ids = Object.keys(S.ui.rem || {}).filter(k => S.ui.rem[k]), invs = D.invoices.filter(i => ids.includes(i.id) && ['sent', 'part_paid'].includes(i.status));
    if (!invs.length) return flash('Tick the invoices on the remittance.', true);
    const due = invs.reduce((s, i) => s + owing(i), 0), amtV = root.querySelector('#rem-amt').value, ref = root.querySelector('#rem-ref').value.trim();
    const amt = amtV === '' ? due : Number(amtV);
    if (Math.abs(amt - due) > 0.005 && !confirm(`The remittance is ${money(amt)} but the ticked invoices come to ${money(due)}. Each ticked invoice will be marked paid in full. Carry on?`)) return;
    if (!confirm(`Mark ${invs.length} invoice${invs.length === 1 ? '' : 's'} paid (${money(due)})${ref ? ' for remittance ' + ref : ''}?`)) return;
    t.disabled = true; let ok = 0; const fails = [];
    const note = `Access to Work remittance${ref ? ' ' + ref : ''}, recorded by ${[S.me.first_name, S.me.last_name].filter(Boolean).join(' ')}`;
    for (const i of invs) { try { await fn({ action: 'mark_paid', invoice_id: i.id, mode: 'bank_transfer', note }); ok++; } catch (e) { fails.push(`${i.payer_name}: ${e.message}`); } }
    S.ui.rem = {}; await load();
    return flash(fails.length ? `${ok} marked paid. ${fails.length} failed: ${fails[0]}` : `${ok} invoice${ok === 1 ? '' : 's'} marked paid. Match the payment to them in Xero.`, !!fails.length);
  }
  if (act === 'atw-recheck') {
    const { data, error } = await sb.rpc('atw_check_invoice', { p_id: t.dataset.id });
    if (error) return flash(error.message, true);
    await load(); return flash((data || []).length ? `Still ${data.length} thing${data.length === 1 ? '' : 's'} to fix.` : 'All checks pass. It can be sent.', !!(data || []).length);
  }
  if (act === 'atw-override') {
    const i = D.invoices.find(x => x.id === t.dataset.id);
    const why = prompt(`Send ${i.payer_name}'s invoice even though it failed:\n• ${(i.check_issues || []).join('\n• ')}\n\nWhy is it OK to send? (This is logged.)`);
    if (why === null) return;
    if (!why.trim()) return flash('Give a reason to send it anyway.', true);
    const { error } = await sb.rpc('atw_override_check', { p_id: i.id, p_reason: why.trim() });
    if (error) return flash(error.message, true);
    await load(); return flash('Override saved. Press Send when ready.');
  }
  if (act.startsWith('al-') || act.startsWith('cd-')) return alAct(act, t, D);
  if (act === 'mg-save') {
    let n = 0;
    const numOrNull = el => el && el.value.trim() !== '' ? Number(el.value) : null;
    for (const f of D.funding.filter(x => x.funding_type === 'atw')) {
      const hr = numOrNull(root.querySelector(`.rt-hr[data-id="${f.id}"]`)), ooh = numOrNull(root.querySelector(`.rt-ooh[data-id="${f.id}"]`));
      if ((f.hourly_rate == null ? null : Number(f.hourly_rate)) !== hr || (f.out_of_hours_rate == null ? null : Number(f.out_of_hours_rate)) !== ooh) {
        const { error } = await sb.rpc('set_funding_rates', { p_funding: f.id, p_hourly: hr, p_out_of_hours: ooh });
        if (error) return flash(`${f.holder_name || f.reference}: ${error.message}`, true);
        n++;
      }
      const nm = root.querySelector(`.mg-name[data-id="${f.id}"]`), em = root.querySelector(`.mg-email[data-id="${f.id}"]`);
      if (!nm || !em) continue;
      const name = nm.value.trim(), email = em.value.trim().toLowerCase();
      if ((f.manager_name || '') === name && (f.manager_email || '') === email) continue;
      const { error } = await sb.rpc('set_funding_manager', { p_funding: f.id, p_name: name, p_email: email });
      if (error) return flash(`${f.holder_name || f.reference}: ${error.message}`, true);
      n++;
    }
    await load(); return flash(n ? `${n} change${n === 1 ? '' : 's'} saved.` : 'Nothing changed.');
  }
  if (act === 'inv-paid') {
    const i = D.invoices.find(x => x.id === t.dataset.id);
    const how = prompt(`Record ${money(owing(i))} received from ${i.payer_name}.\nHow was it paid? Type: bank, card, cheque, cash or other`, 'bank');
    if (how === null) return;
    const mode = { bank: 'bank_transfer', card: 'card', cheque: 'cheque', cash: 'cash' }[how.trim().toLowerCase()] || 'other';
    t.disabled = true;
    try { await fn({ action: 'mark_paid', invoice_id: i.id, mode, note: 'Marked paid in the ClickBSL finance panel by ' + [S.me.first_name, S.me.last_name].filter(Boolean).join(' ') }); await load(); return flash('Payment recorded in the CRM. Xero will update from there.'); }
    catch (e) { t.disabled = false; return flash(e.message, true); }
  }
  if (act === 'inv-void') {
    const i = D.invoices.find(x => x.id === t.dataset.id), hand = (i.lines || []).some(l => l.hand || l.edited), ses = (i.lines || []).some(l => l.ledger_id);
    if (!confirm('Void this invoice?' + (ses ? ' Its sessions go back to "Ready to invoice".' : '') + (hand ? ' Lines typed or changed by hand are cancelled.' : ''))) return;
    try { await fn({ action: 'void', invoice_id: t.dataset.id }); await load(); return flash('Invoice voided.' + (ses ? ' Its sessions are back in Ready to invoice.' : '')); }
    catch (e) { return flash(e.message, true); }
  }
  if (act === 'inv-csv') {
    const rows = [['Invoice', 'Issue date', 'Due date', 'Who pays', 'Type', 'Email', 'Period start', 'Period end', 'Net', 'VAT', 'Total', 'Paid', 'Status']];
    D.invoices.forEach(i => rows.push([i.invoice_number || '', i.issue_date, i.due_date, i.payer_name, KIND[i.payer_kind] || '', i.payer_email, i.period_start, i.period_end, i.subtotal, i.vat, i.total, i.amount_paid, i.status]));
    return csv(`clickbsl-invoices-${ymd(new Date())}.csv`, rows);
  }

  if (act === 'pr-create') {
    const from = root.querySelector('#pr-from').value, to = root.querySelector('#pr-to').value;
    if (!from || !to) return flash('Choose the dates for the pay run.', true);
    S.ui.pfrom = from; S.ui.pto = to;
    const { data, error } = await sb.rpc('create_pay_run', { p_from: from, p_to: to });
    if (error) return flash(error.message, true);
    S.ui.propen = data; await load(); return flash('Draft pay run created. Check it, then approve to issue the self-billed invoices.');
  }
  if (act === 'pr-approve') {
    const st = D.statements.filter(s => s.pay_run_id === t.dataset.id);
    const missing = st.filter(s => !(D.people.find(p => p.id === s.interpreter_id) || {}).self_bill_agreed_at);
    if (missing.length) return flash(`${missing.map(s => pname(D, s.interpreter_id)).join(', ')} must accept the self-billing agreement in their portal first.`, true);
    if (!confirm('Approve this pay run? Each interpreter gets a numbered self-billed invoice in their portal.')) return;
    const { error } = await sb.rpc('approve_pay_run', { p_id: t.dataset.id });
    if (error) return flash(error.message, true);
    await load(); return flash('Pay run approved. Statements are in each interpreter\'s portal.');
  }
  if (act === 'pr-delete') {
    if (!confirm('Delete this draft pay run? The sessions go back to "not in a pay run".')) return;
    const { error } = await sb.rpc('delete_pay_run', { p_id: t.dataset.id });
    if (error) return flash(error.message, true);
    await load(); return flash('Draft pay run deleted.');
  }
  if (act === 'pr-paid') {
    if (!confirm('Mark everyone in this pay run as paid? Do this once the bank payments have gone.')) return;
    const { error } = await sb.rpc('mark_pay_run_paid', { p_id: t.dataset.id });
    if (error) return flash(error.message, true);
    await load(); return flash('Pay run marked paid.');
  }
  if (act === 'bk-edit') { S.ui.bkedit = t.dataset.id || null; return draw(); }
  if (act === 'bk-save') {
    const v = k => root.querySelector('#fbk-' + k)?.value?.trim() || '';
    const sort = v('sort').replace(/\D/g, ''), acc = v('acc').replace(/\D/g, '');
    if (v('name').length < 2 || sort.length !== 6 || acc.length !== 8) return flash('Add the name on the account, a 6-number sort code and an 8-number account number.', true);
    if (!confirm(`Save these bank details for ${pname(D, t.dataset.id)}?\n${v('name')} · ${sort.replace(/(..)(..)(..)/, '$1-$2-$3')} · ${acc}\n\nThey'll get an email saying finance changed them.`)) return;
    const { error } = await sb.rpc('finance_set_bank_details', { p_person: t.dataset.id, p_account_name: v('name'), p_sort_code: sort, p_account_number: acc });
    if (error) return flash(error.message, true);
    S.ui.bkedit = null; await load(); return flash('Bank details saved.');
  }
  if (act === 'pr-revolut') {
    // Revolut Business bulk payment file (Payments → Transfer → Bulk). Check the headers against Revolut's own template the first time.
    const run = D.runs.find(r => r.id === t.dataset.id), st = D.statements.filter(s => s.pay_run_id === run.id && Number(s.total) > 0);
    const { data: full, error } = await sb.rpc('finance_bank_details', { p_people: st.map(s => s.interpreter_id) });
    if (error) return flash(error.message, true);
    const by = Object.fromEntries((full || []).map(b => [b.person_id, b]));
    const missing = st.filter(s => !by[s.interpreter_id]).map(s => pname(D, s.interpreter_id));
    const recent = st.filter(s => by[s.interpreter_id] && (Date.now() - new Date(by[s.interpreter_id].updated_at)) < 14 * 864e5).map(s => pname(D, s.interpreter_id));
    if (missing.length && !confirm(`No bank details for: ${missing.join(', ')}.\nThey'll be left out of the file. Carry on?`)) return;
    if (recent.length && !confirm(`Bank details changed in the last 14 days for: ${recent.join(', ')}.\nCheck each change is genuine before paying. Carry on?`)) return;
    const rows = [['Name', 'Recipient type', 'IBAN', 'BIC', 'Account number', 'Sort code or Routing number', 'Recipient country', 'Currency', 'Amount', 'Payment reference']];
    st.filter(s => by[s.interpreter_id]).forEach(s => { const b = by[s.interpreter_id];
      rows.push([b.account_name, 'Individual', '', '', b.account_number, b.sort_code, 'GB', 'GBP', Number(s.total).toFixed(2), String(s.statement_no || 'ClickBSL pay').slice(0, 18)]); });
    return csv(`clickbsl-revolut-${run.period_end}.csv`, rows);
  }
  if (act === 'pr-xero' || act === 'pr-bank') {
    const run = D.runs.find(r => r.id === t.dataset.id), st = D.statements.filter(s => s.pay_run_id === run.id);
    if (act === 'pr-bank') {
      const rows = [['Interpreter', 'Email', 'Statement', 'Amount', 'Reference']];
      st.forEach(s => rows.push([pname(D, s.interpreter_id), (D.people.find(p => p.id === s.interpreter_id) || {}).email || '', s.statement_no || '', Number(s.total).toFixed(2), s.statement_no || 'ClickBSL pay']));
      return csv(`clickbsl-payments-${run.period_end}.csv`, rows);
    }
    const rows = [['*ContactName', 'EmailAddress', '*InvoiceNumber', '*InvoiceDate', '*DueDate', 'Description', '*Quantity', '*UnitAmount', '*AccountCode', '*TaxType', 'Currency']];
    const due = ymd(addDays(new Date(), 7));
    st.forEach(s => (s.lines || []).forEach(l => rows.push([pname(D, s.interpreter_id), (D.people.find(p => p.id === s.interpreter_id) || {}).email || '', s.statement_no || 'DRAFT', (s.issued_at || new Date().toISOString()).slice(0, 10), due,
      `${l.reference || ''} ${svc(l.service)} ${l.date}`.trim(), 1, Number(l.amount).toFixed(2), '310', s.vat_number ? '20% (VAT on Expenses)' : 'No VAT', 'GBP'])));
    return csv(`clickbsl-xero-bills-${run.period_end}.csv`, rows);
  }
  if (act === 'st-view') { const s = D.statements.find(x => x.id === t.dataset.id); return printDoc(s.statement_no || 'Draft statement', statementHtml(D, s)); }

  if (act === 'atw-sheet' || act === 'atw-csv') {
    const m = S.ui.amonth || lastMonth(), a = monthStart(m), z = monthEnd(m);
    const { data: tsh } = await sb.from('timesheets').select('booking_id,start_time,end_time,worked_minutes').eq('status', 'approved');
    const tmap = Object.fromEntries((tsh || []).map(x => [x.booking_id, x]));
    const rowsFor = f => D.ledger.filter(l => l.entry_type === 'charge' && l.funding_id === f.id && l.status !== 'void' && l.entry_date >= a && l.entry_date <= z).sort((x, y) => x.entry_date < y.entry_date ? -1 : 1);
    if (act === 'atw-csv') {
      const rows = [['Client', 'ATW reference', 'Date', 'Booking', 'Start', 'Finish', 'Hours billed', 'Cost (net)']];
      D.funding.filter(f => f.funding_type === 'atw').forEach(f => rowsFor(f).forEach(l => { const x = tmap[l.booking_id] || {}; rows.push([f.holder_name, f.atw_reference, l.entry_date, l.booking_reference, x.start_time || '', x.end_time || '', (l.minutes / 60).toFixed(2), Number(l.amount).toFixed(2)]); }));
      return csv(`clickbsl-atw-${m}.csv`, rows);
    }
    const f = D.funding.find(x => x.id === t.dataset.id), rs = rowsFor(f), tot = rs.reduce((s, l) => s + Number(l.amount), 0);
    return printDoc('Access to Work claim ' + m, `<img src="${LOGO}" alt="ClickBSL"><h1>Access to Work: support received</h1>
      <div class="muted">${monthName(m)} · supplier ClickBSL</div>
      <div class="box"><div><b>Client</b><br>${esc(f.holder_name || '')}<br>ATW reference ${esc(f.atw_reference || '—')}</div><div><b>Award</b><br>${money(f.award_amount)} to ${fdatey(f.end_date)}<br>${money(f.amount_remaining)} remaining</div></div>
      <table><tr><th>Date</th><th>Booking</th><th>Start</th><th>Finish</th><th>Hours</th><th class="r">Cost (net)</th></tr>
      ${rs.map(l => { const x = tmap[l.booking_id] || {}; return `<tr><td>${fdatey(l.entry_date)}</td><td>${esc(l.booking_reference || '')}</td><td>${esc(x.start_time || '')}</td><td>${esc(x.end_time || '')}</td><td>${(l.minutes / 60).toFixed(2)}</td><td class="r">${money(l.amount)}</td></tr>`; }).join('')}
      <tr class="tot"><td colspan="5">Total for ${monthName(m)} (before VAT)</td><td class="r">${money(tot)}</td></tr></table>
      <div class="note">Use these figures on your Access to Work claim form. The matching invoice from ClickBSL shows the VAT and invoice number.</div>`);
  }


  if (act === 'mp-item') { const pr = (D.cfg.products || {})[t.value]; if (pr) root.querySelector('#mp-amount').value = pr.price; return; }
  if (act === 'mp-go') {
    const holder = root.querySelector('#mp-holder').value, item = root.querySelector('#mp-item').value, amount = root.querySelector('#mp-amount').value, ref = root.querySelector('#mp-ref').value.trim();
    if (!holder || !item) return flash('Choose who paid and what for.', true);
    if (!(Number(amount) > 0)) return flash('Enter the amount received.', true);
    const { data, error } = await sb.rpc('record_payment', { p: { person_id: holder, item, amount: Number(amount), payment_id: ref ? 'manual-' + ref : null, source: 'manual' } });
    if (error) return flash(error.message, true);
    await sb.from('payment_events').insert({ source: 'manual', payment_id: ref || null, item, amount: Number(amount), outcome: data.duplicate ? 'duplicate' : 'ok', detail: data }).then(() => {}, () => {});
    await load(); return flash(data.duplicate ? 'That reference was already recorded, so nothing changed.' : 'Payment recorded and minutes updated.');
  }
  if (act === 'ad-kind') { S.ui.adkind = t.value; return draw(); }
  if (act === 'ad-go') {
    const v = id => (root.querySelector('#' + id)?.value || '').trim();
    const p = { kind: v('ad-kind'), booking_reference: v('ad-ref'), person_id: v('ad-person') || null, amount: Number(v('ad-amount')), reason: v('ad-reason'), date: v('ad-date') };
    const { error } = await sb.rpc('finance_adjust', { p });
    if (error) return flash(error.message, true);
    await load(); return flash(p.kind.startsWith('client') ? 'Adjustment added. It will go on their next invoice.' : 'Adjustment added. It will go in the next pay run.');
  }
  if (act === 'rc-save') {
    const g = id => root.querySelector('#' + id), nv = id => g(id).value === '' ? null : Number(g(id).value);
    const rc = { ...(D.cfg.rate_card || {}), auto_confirm_hours: nv('rc-auto'), low_funding_share: nv('rc-low'), client_confirmation_required: g('rc-conf').checked };
    const { error } = await sb.from('app_settings').update({ value: rc }).eq('key', 'rate_card');
    if (error) return flash(error.message, true);
    await load(); return flash('Timesheet rules saved.');
  }
  if (act === 'pr-save') {
    const P = JSON.parse(JSON.stringify(D.cfg.products || {}));
    for (const [k, p] of Object.entries(P)) {
      const pr = root.querySelector('#pr-price-' + k).value, mi = root.querySelector('#pr-min-' + k).value, ro = root.querySelector('#pr-roll-' + k);
      p.price = Number(pr); p.minutes = mi === '' ? null : Number(mi); if (ro) p.rollover = ro.checked;
      if (!(p.price > 0)) return flash(`Enter a price for ${p.label}.`, true);
    }
    const prices = Object.values(P).map(p => p.price);
    if (new Set(prices).size !== prices.length) return flash('Two products have the same price. Payments are matched by price, so make each one different.', true);
    const { error } = await sb.from('app_settings').update({ value: P }).eq('key', 'products');
    if (error) return flash(error.message, true);
    flash('Saved. Updating the CRM prices…');
    try { await fn({ action: 'sync_products' }); await load(); return flash('Products saved. The website and CRM prices now match.'); }
    catch (e) { await load(); return flash('Saved here and on the website, but the CRM prices didn\'t update: ' + e.message + '. Use "Sync to CRM" to retry.', true); }
  }
  if (act === 'pr-sync') {
    t.disabled = true;
    try { const r = await fn({ action: 'sync_products' }); await load(); const v = Object.values(r.products || {}); return flash(`CRM prices checked: ${v.filter(x => x !== 'already matches').length} changed, ${v.filter(x => x === 'already matches').length} already matched.`); }
    catch (e) { t.disabled = false; return flash(e.message, true); }
  }
  if (act === 'x-from' || act === 'x-to') { S.ui[act === 'x-from' ? 'xfrom' : 'xto'] = t.value; return; }
  if (['x-summary', 'x-vat', 'x-ledger', 'x-inv', 'x-sb'].includes(act)) {
    const a = root.querySelector('#x-from').value, z = root.querySelector('#x-to').value;
    if (!a || !z || z < a) return flash('Choose a valid date range.', true);
    const R = rangeData(D, a, z), title = `${fdatey(a)} – ${fdatey(z)}`;
    if (act === 'x-ledger') { const rows = [['Date', 'Type', 'Direction', 'Amount', 'Minutes', 'Status', 'Booking', 'Funding', 'Description', 'Invoice id', 'Statement id']]; R.L.forEach(l => rows.push([l.entry_date, l.entry_type, l.direction, l.amount, l.minutes, l.status, l.booking_reference, l.funding_reference, l.description, l.invoice_id, l.pay_statement_id])); return csv(`clickbsl-ledger-${a}-to-${z}.csv`, rows); }
    if (act === 'x-inv') { const rows = [['Invoice', 'Issue date', 'Who pays', 'Type', 'Net', 'VAT', 'Total', 'Paid', 'Status']]; R.inv.forEach(i => rows.push([i.invoice_number, i.issue_date, i.payer_name, KIND[i.payer_kind], i.subtotal, i.vat, i.total, i.amount_paid, i.status])); return csv(`clickbsl-invoices-${a}-to-${z}.csv`, rows); }
    if (act === 'x-sb') { const rows = [['Statement', 'Issued', 'Interpreter', 'VAT number', 'Net', 'VAT', 'Total', 'Status']]; R.st.forEach(s => rows.push([s.statement_no, (s.issued_at || '').slice(0, 10), pname(D, s.interpreter_id), s.vat_number, s.subtotal, s.vat, s.total, s.status])); return csv(`clickbsl-self-billed-${a}-to-${z}.csv`, rows); }
    const sum = (xs, k) => xs.reduce((s, x) => s + Number(x[k] || 0), 0);
    if (act === 'x-vat') return printDoc('VAT summary ' + title, `<img src="${LOGO}" alt="ClickBSL"><h1>VAT summary</h1><div class="muted">${title}</div>
      <h2>Sales (client invoices issued)</h2><table><tr><th>Invoices</th><th class="r">Net</th><th class="r">VAT</th><th class="r">Total</th></tr><tr><td>${R.inv.length}</td><td class="r">${money(sum(R.inv, 'subtotal'))}</td><td class="r">${money(sum(R.inv, 'vat'))}</td><td class="r">${money(sum(R.inv, 'total'))}</td></tr></table>
      <h2>Purchases (self-billed invoices issued)</h2><table><tr><th>Statements</th><th class="r">Net</th><th class="r">VAT</th><th class="r">Total</th></tr><tr><td>${R.st.length}</td><td class="r">${money(sum(R.st, 'subtotal'))}</td><td class="r">${money(sum(R.st, 'vat'))}</td><td class="r">${money(sum(R.st, 'total'))}</td></tr></table>
      <div class="note">For checking against Xero before you file. Xero holds the VAT return itself. Minutes packs and Home plans are taken through the CRM payment links and are not included here.</div>`);
    const margin = R.revenue - R.cost, unpaid = D.invoices.filter(i => ['sent', 'part_paid'].includes(i.status)).reduce((s, i) => s + owing(i), 0);
    return printDoc('Month-end summary ' + title, `<img src="${LOGO}" alt="ClickBSL"><h1>Finance summary</h1><div class="muted">${title} · produced ${fdatey(ymd(new Date()))}</div>
      <table><tr><td>Revenue (sessions + adjustments)</td><td class="r">${money(R.revenue)}</td></tr><tr><td>Interpreter costs</td><td class="r">${money(R.cost)}</td></tr>
      <tr class="tot"><td>Gross margin</td><td class="r">${money(margin)}${R.revenue ? ' (' + Math.round(100 * margin / R.revenue) + '%)' : ''}</td></tr></table>
      <h2>Money in</h2><table><tr><td>Invoices issued (${R.inv.length})</td><td class="r">${money(sum(R.inv, 'total'))}</td></tr><tr><td>Invoices paid (${R.paid.length})</td><td class="r">${money(sum(R.paid, 'amount_paid'))}</td></tr><tr><td>Minutes packs and plans (${R.packs.length})</td><td class="r">${money(sum(R.packs, 'amount'))}</td></tr></table>
      <h2>Money out</h2><table><tr><td>Self-billed invoices issued (${R.st.length})</td><td class="r">${money(sum(R.st, 'total'))}</td></tr><tr><td>…of which paid</td><td class="r">${money(sum(R.st.filter(s => s.status === 'paid'), 'total'))}</td></tr></table>
      <h2>Outstanding now</h2><table><tr><td>Unpaid client invoices</td><td class="r">${money(unpaid)}</td></tr><tr><td>Approved sessions not yet invoiced</td><td class="r">${money(D.ready.filter(r => r.payer.kind !== 'prepaid').reduce((s, r) => s + Number(r.amount), 0))}</td></tr>
      <tr><td>Interpreter pay not yet paid</td><td class="r">${money(D.ledger.filter(l => l.entry_type === 'interpreter_payout' && ['pending', 'invoiced'].includes(l.status)).reduce((s, l) => s + (l.direction === 'debit' ? -1 : 1) * Number(l.amount), 0))}</td></tr></table>`);
  }

  if (act === 'fs-save') {
    const v = id => root.querySelector('#' + id).value.trim();
    const value = { ...FIN(), vat_rate: Number(v('fs-vat') || 0), payment_terms_days: Number(v('fs-terms') || 30), self_bill_vat_rate: Number(v('fs-sbvat') || 0), crm_user_id: v('fs-user') || null, invoice_note: v('fs-note'), auto_invoices: root.querySelector('#fs-auto').checked,
      notify_emails: v('fs-notify').split(/[,;\s]+/).map(x => x.trim()).filter(x => /^\S+@\S+\.\S+$/.test(x)),
      bank_details: v('fs-bank') || null, pay_link_template: v('fs-paylink') || null, min_margin_pct: v('fs-minm') === '' ? 20 : Number(v('fs-minm')) };
    const days = v('fs-remind').split(/[,\s]+/).map(Number).filter(x => x > 0 && x < 400);
    { const r = await sb.from('app_settings').update({ value: { ...(D.cfg.funding_rules || {}), reminder_days: days.length ? [...new Set(days)].sort((a, b) => b - a) : [90, 60, 30], block_over_reservation: root.querySelector('#fs-block').checked } }).eq('key', 'funding_rules'); if (r.error) return flash(r.error.message, true); }
    { const hols = v('fs-hols').split(/[,\s]+/).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x)); const r = await sb.from('app_settings').update({ value: [...new Set(hols)].sort() }).eq('key', 'bank_holidays'); if (r.error) return flash(r.error.message, true); }
    if (value.pay_link_template && !/^https:\/\/\S+\{id\}/.test(value.pay_link_template)) return flash('The payment link must start with https:// and contain {id}.', true);
    const { error } = await sb.from('app_settings').update({ value }).eq('key', 'finance');
    if (error) return flash(error.message, true);
    await load(); return flash('Finance settings saved.');
  }
}

// pricing calculator recalculates as you type
root.addEventListener('input', e => { iedInput(e); ltrInput(e); if ((e.target.id || '').startsWith('pc-')) pcCalc(e.target.id === 'pc-svc'); });
