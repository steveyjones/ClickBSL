// ===== Finance (invoices, self-billing pay runs, Access to Work) =====
async function LOAD() {
  const since = new Date(); since.setMonth(since.getMonth() - 13); const sinceS = since.toISOString().slice(0, 10);
  const [ledger, invoices, runs, statements, funding, people, settings, ready, events] = await Promise.all([
    q(sb.from('ledger_entries').select('*').gte('entry_date', sinceS).limit(10000)),
    q(sb.from('invoices').select('*').order('created_at', { ascending: false }).limit(1000)),
    q(sb.from('pay_runs').select('*').order('created_at', { ascending: false }).limit(200)),
    q(sb.from('pay_statements').select('*').limit(3000)),
    q(sb.from('funding_accounts').select('*').order('end_date')),
    q(sb.from('people').select('id,first_name,last_name,email,roles,self_bill_agreed_at,vat_number')),
    q(sb.from('app_settings').select('key, value')),
    sb.rpc('finance_uninvoiced', { p_to: null }).then(r => { if (r.error) throw r.error; return r.data || []; }),
    q(sb.from('payment_events').select('received_at,amount,outcome').gte('received_at', sinceS).limit(5000)),
  ]);
  const cfg = Object.fromEntries((settings || []).map(r => [r.key, r.value]));
  return { ledger, invoices, runs, statements, funding, people, cfg, ready, events };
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
const INV_TONE = { draft: '', sent: 'bl', part_paid: 'a', paid: 'g', void: 'r' };
const invBadge = i => {
  const overdue = ['sent', 'part_paid'].includes(i.status) && i.due_date && daysTo(i.due_date) < 0;
  return overdue ? `<span class="b r">Overdue ${-daysTo(i.due_date)}d</span>` : `<span class="b ${INV_TONE[i.status] || ''}">${esc({ part_paid: 'Part paid' }[i.status] || label(i.status))}</span>`;
};
const owing = i => Math.max(0, Number(i.total) - Number(i.amount_paid || 0));
function csv(name, rows) {
  const s = rows.map(r => r.map(v => { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(',')).join('\n');
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([s], { type: 'text/csv' })); a.download = name; document.body.appendChild(a); a.click(); a.remove();
}
function printDoc(title, body) {
  const w = window.open('', '_blank');
  if (!w) return flash('Your browser blocked the new window. Allow pop-ups for this page and try again.', true);
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
    body{font-family:Montserrat,Arial,sans-serif;color:#04193f;margin:32px;font-size:13px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:18px 0 6px}
    table{width:100%;border-collapse:collapse;margin-top:8px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #e2e8f2}th{font-size:11px;text-transform:uppercase;color:#5b6b85}
    td.r,th.r{text-align:right}.muted{color:#5b6b85}.box{display:flex;justify-content:space-between;gap:24px;margin:14px 0}.tot td{font-weight:700}
    .note{margin-top:22px;padding:10px 12px;background:#f3f6fb;border-radius:8px}img{height:42px}@media print{button{display:none}}</style></head>
    <body><button onclick="print()" style="float:right;padding:8px 14px">Print / save as PDF</button>${body}</body></html>`);
  w.document.close();
}

function VIEW(D) {
  const tab = S.ui.ftab || 'overview';
  const tabs = [['overview', 'Overview'], ['ready', `Ready to invoice${D.ready.filter(r => r.payer.kind !== 'prepaid').length ? ' (' + new Set(D.ready.filter(r => r.payer.kind !== 'prepaid').map(r => r.payer.key)).size + ')' : ''}`],
    ['invoices', 'Invoices'], ['pay', 'Interpreter pay'], ['atw', 'Access to Work'], ['settings', 'Settings']];
  const bar = `<div class="seg" style="margin-bottom:14px;flex-wrap:wrap">${tabs.map(([k, l]) => `<button data-act="ftab" data-t="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>`;
  const body = { overview: overviewView, ready: readyView, invoices: invoicesView, pay: payView, atw: atwView, settings: settingsView }[tab](D);
  return bar + body;
}

// ---------- 1. Overview ----------
function monthFigures(D, m) {
  const a = monthStart(m), z = monthEnd(m), inM = l => l.entry_date >= a && l.entry_date <= z && l.status !== 'void';
  const revenue = D.ledger.filter(l => l.entry_type === 'charge' && inM(l)).reduce((s, l) => s + Number(l.amount), 0);
  const cost = D.ledger.filter(l => l.entry_type === 'interpreter_payout' && inM(l)).reduce((s, l) => s + Number(l.amount), 0);
  const invCash = D.invoices.filter(i => i.paid_at && i.paid_at.slice(0, 10) >= a && i.paid_at.slice(0, 10) <= z).reduce((s, i) => s + Number(i.amount_paid || 0), 0);
  const packCash = D.events.filter(e => e.outcome === 'ok' && e.received_at.slice(0, 10) >= a && e.received_at.slice(0, 10) <= z).reduce((s, e) => s + Number(e.amount || 0), 0);
  return { revenue, cost, margin: revenue - cost, pct: revenue ? Math.round(100 * (revenue - cost) / revenue) : null, cash: invCash + packCash };
}
function overviewView(D) {
  const m = S.ui.fmonth || thisMonth(), f = monthFigures(D, m);
  const readyAmt = D.ready.filter(r => r.payer.kind !== 'prepaid').reduce((s, r) => s + Number(r.amount), 0);
  const owedPay = D.ledger.filter(l => l.entry_type === 'interpreter_payout' && ['pending', 'invoiced'].includes(l.status)).reduce((s, l) => s + Number(l.amount), 0);
  const open = D.invoices.filter(i => ['sent', 'part_paid'].includes(i.status));
  const overdue = open.filter(i => i.due_date && daysTo(i.due_date) < 0);
  const drafts = D.invoices.filter(i => i.status === 'draft');
  const months = Array.from({ length: 6 }, (_, k) => { const d = new Date(m + '-15'); d.setMonth(d.getMonth() - k); return ymd(d).slice(0, 7); });
  const age = [['Not due yet', i => !i.due_date || daysTo(i.due_date) >= 0], ['1–30 days late', i => daysTo(i.due_date) < 0 && daysTo(i.due_date) >= -30], ['31–60 days late', i => daysTo(i.due_date) < -30 && daysTo(i.due_date) >= -60], ['Over 60 days late', i => daysTo(i.due_date) < -60]];
  return `<div class="row" style="justify-content:space-between;align-items:flex-end"><h1 style="margin:0">Finance</h1>
    <label class="small">Month <input type="month" value="${m}" data-change="fmonth"></label></div>
  <div class="tiles" style="margin-top:12px">
    ${tile('Revenue', money(f.revenue), monthName(m))}
    ${tile('Interpreter costs', money(f.cost), 'approved pay')}
    ${tile('Gross margin', money(f.margin), f.pct == null ? '' : f.pct + '%', f.pct == null ? '' : f.pct >= 25 ? 'g' : f.pct >= 15 ? 'a' : 'r')}
    ${tile('Cash in', money(f.cash), 'invoices paid + minutes bought')}
  </div>
  <div class="tiles">
    ${tile('Ready to invoice', money(readyAmt), 'approved, not invoiced', readyAmt ? 'a' : 'g')}
    ${tile('Draft invoices', drafts.length, drafts.length ? money(drafts.reduce((s, i) => s + Number(i.total), 0)) + ' not sent' : 'none', drafts.length ? 'a' : '')}
    ${tile('Unpaid invoices', money(open.reduce((s, i) => s + owing(i), 0)), overdue.length ? overdue.length + ' overdue' : 'none overdue', overdue.length ? 'r' : 'g')}
    ${tile('Owed to interpreters', money(owedPay), 'approved, not yet paid', owedPay ? 'a' : 'g')}
  </div>
  <div class="grid g2" style="margin-top:16px">
    <div class="card"><h2>Last 6 months</h2><table><tr><th>Month</th><th>Revenue</th><th>Costs</th><th>Margin</th></tr>
      ${months.map(k => { const x = monthFigures(D, k); return `<tr><td><b>${monthName(k)}</b></td><td>${money(x.revenue)}</td><td>${money(x.cost)}</td><td>${money(x.margin)}${x.pct == null ? '' : ` <span class="muted small">${x.pct}%</span>`}</td></tr>`; }).join('')}</table>
      <p class="muted small">Revenue and costs are counted on the session date, once the timesheet is approved.</p></div>
    <div class="card"><h2>Who owes us</h2><table>${age.map(([l, fn]) => { const xs = open.filter(fn); return `<tr><td>${l}</td><td>${xs.length} invoice${xs.length === 1 ? '' : 's'}</td><td><b>${money(xs.reduce((s, i) => s + owing(i), 0))}</b></td></tr>`; }).join('')}</table>
      ${overdue.length ? `<h3 style="margin:14px 0 6px">Chase list</h3><table>${overdue.sort((a, b) => a.due_date < b.due_date ? -1 : 1).slice(0, 10).map(i => `<tr><td><b>${esc(i.payer_name)}</b><div class="muted small">${esc(i.invoice_number ? 'INV ' + i.invoice_number : '')} · ${esc(i.payer_email || '')}</div></td><td>${money(owing(i))}</td><td>${invBadge(i)}</td></tr>`).join('')}</table>` : ''}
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
    ${bill.flatMap(x => x.rows.map(r => `<tr><td>${fdatey(r.date)}</td><td class="small">${esc(x.payer.name)}</td><td class="small">${esc(r.reference || '')} · ${esc(svc(r.service))}${r.start_time ? ' · ' + esc(r.start_time) : ''} · ${hmin(r.minutes)}${r.deaf_person ? ' · ' + esc(r.deaf_person) : ''}</td><td>${money(r.amount)}</td></tr>`)).join('')}</table></div>` : ''}`;
}

// ---------- Invoices ----------
function invoicesView(D) {
  const f = S.ui.ifilter || 'open';
  const list = D.invoices.filter(i => f === 'all' ? true : f === 'open' ? ['draft', 'sent', 'part_paid'].includes(i.status) : i.status === f);
  return `<div class="row" style="justify-content:space-between"><h1 style="margin:0">Invoices</h1>
    <div class="row"><select data-change="ifilter">${[['open', 'Open'], ['draft', 'Draft'], ['sent', 'Sent'], ['paid', 'Paid'], ['void', 'Void'], ['all', 'All']].map(([k, l]) => `<option value="${k}" ${f === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <button class="sm sec" data-act="inv-refresh">Check CRM for payments</button><button class="sm sec" data-act="inv-csv">Export CSV</button></div></div>
  <div class="card" style="margin-top:12px">${list.length ? `<table><tr><th>Invoice</th><th>Who pays</th><th>Period</th><th>Total</th><th>Paid</th><th>Status</th><th></th></tr>
    ${list.map(i => `<tr><td><b>${esc(i.invoice_number ? 'INV ' + i.invoice_number : 'Draft')}</b><div class="muted small">${fdatey(i.issue_date)}${i.due_date ? ' · due ' + fdatey(i.due_date) : ''}</div></td>
      <td>${esc(i.payer_name)}<div class="muted small">${KIND[i.payer_kind] || ''} · ${esc(i.payer_email || 'no email')}</div></td>
      <td class="small">${fdatey(i.period_start)} – ${fdatey(i.period_end)}<div class="muted">${(i.lines || []).length} session${(i.lines || []).length === 1 ? '' : 's'}</div></td>
      <td>${money(i.total)}${Number(i.vat) ? `<div class="muted small">incl. VAT ${money(i.vat)}</div>` : ''}</td><td>${money(i.amount_paid)}</td>
      <td>${invBadge(i)}${i.crm_error ? `<div class="small" style="color:#9b1f1f;max-width:220px">CRM: ${esc(i.crm_error.slice(0, 140))}</div>` : !i.crm_invoice_id && i.status !== 'void' ? '<div class="muted small">Not in CRM yet</div>' : ''}</td>
      <td style="white-space:nowrap;text-align:right">
        ${i.status === 'void' ? '' : !i.crm_invoice_id ? `<button class="sm" data-act="inv-push" data-id="${i.id}">Put in CRM</button>` : ''}
        ${i.crm_invoice_id && i.status === 'draft' ? `<button class="sm" data-act="inv-send" data-id="${i.id}">Send</button>` : ''}
        ${i.crm_invoice_id && ['draft', 'sent', 'part_paid'].includes(i.status) ? `<button class="sm sec" data-act="inv-paid" data-id="${i.id}">Mark paid</button>` : ''}
        ${['draft', 'sent'].includes(i.status) ? `<button class="sm sec" data-act="inv-void" data-id="${i.id}">Void</button>` : ''}
        <button class="sm ghost" data-act="inv-view" data-id="${i.id}">Lines</button></td></tr>
      ${S.ui.ivopen === i.id ? `<tr><td colspan="7" style="background:#f6f8fc"><table>${(i.lines || []).map(l => `<tr><td class="small">${fdatey(l.date)}</td><td class="small">${esc(l.reference || '')} · ${esc(svc(l.service))}${l.start_time ? ' · ' + esc(l.start_time) : ''} · ${hmin(l.minutes)}${l.deaf_person ? ' · ' + esc(l.deaf_person) : ''}</td><td class="small">${money(l.amount)}</td></tr>`).join('')}</table></td></tr>` : ''}`).join('')}</table>`
    : '<div class="empty">No invoices here.</div>'}
  <p class="muted small">Invoices are created in the CRM and flow into Xero. Card payments through the invoice link update automatically (checked hourly). For bank transfers, use <b>Mark paid</b> here so the CRM, Xero and this page all agree. Never mark it paid only in Xero: that doesn't flow back.</p></div>`;
}

// ---------- 3. Interpreter pay (self-billing) ----------
function payView(D) {
  const unrun = D.ledger.filter(l => l.entry_type === 'interpreter_payout' && l.status === 'pending' && !l.pay_statement_id);
  const lm = lastMonth(), from = S.ui.pfrom || monthStart(lm), to = S.ui.pto || monthEnd(lm);
  const noAgree = [...new Set(unrun.map(l => l.person_id).filter(Boolean))].filter(id => !(D.people.find(p => p.id === id) || {}).self_bill_agreed_at);
  return `<h1>Interpreter pay</h1>
  <div class="card"><div class="row" style="justify-content:space-between;align-items:flex-end;gap:12px;flex-wrap:wrap">
    <div><b>${money(unrun.reduce((s, l) => s + Number(l.amount), 0))}</b> approved pay not in a pay run yet <span class="muted small">(${unrun.length} session${unrun.length === 1 ? '' : 's'})</span></div>
    <div class="row"><label class="small">From <input type="date" id="pr-from" value="${from}"></label><label class="small">To <input type="date" id="pr-to" value="${to}"></label><button data-act="pr-create">Create pay run</button></div></div>
    ${noAgree.length ? `<div class="msg err small" style="margin-top:10px">${noAgree.map(id => esc(pname(D, id))).join(', ')} ${noAgree.length === 1 ? 'hasn\'t' : 'haven\'t'} accepted the self-billing agreement yet. They can accept it in their interpreter portal; you can't approve a pay run until they have.</div>` : ''}
    <p class="muted small">ClickBSL self-bills: we issue the invoice on the interpreter's behalf (numbered SB-…). They see it in their portal and don't send us their own invoice.</p></div>
  ${D.runs.map(r => { const st = D.statements.filter(s => s.pay_run_id === r.id); const open = S.ui.propen === r.id || D.runs[0].id === r.id;
    return `<div class="card" style="margin-top:16px"><div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:8px">
      <div><h2 style="margin:0">Pay run ${fdatey(r.period_start)} – ${fdatey(r.period_end)}</h2><div class="muted small">${st.length} interpreter${st.length === 1 ? '' : 's'} · ${money(r.total)} · ${badge(r.status === 'approved' ? 'sent' : r.status === 'draft' ? 'pending' : 'paid').replace('Sent', 'Approved').replace('Pending', 'Draft')}</div></div>
      <div class="row">${r.status === 'draft' ? `<button class="sm" data-act="pr-approve" data-id="${r.id}">Approve &amp; issue statements</button><button class="sm sec" data-act="pr-delete" data-id="${r.id}">Delete draft</button>` : ''}
        ${r.status === 'approved' ? `<button class="sm" data-act="pr-paid" data-id="${r.id}">Mark all paid</button>` : ''}
        <button class="sm sec" data-act="pr-xero" data-id="${r.id}">Xero bills CSV</button><button class="sm sec" data-act="pr-bank" data-id="${r.id}">Payments list CSV</button>
        <button class="sm ghost" data-act="pr-toggle" data-id="${r.id}">${open ? 'Hide' : 'Show'}</button></div></div>
      ${open ? `<table style="margin-top:10px"><tr><th>Interpreter</th><th>Statement</th><th>Sessions</th><th>Net</th><th>VAT</th><th>Total</th><th></th></tr>
        ${st.map(s => { const p = D.people.find(x => x.id === s.interpreter_id) || {}; return `<tr><td><b>${esc(pname(D, s.interpreter_id))}</b><div class="muted small">${p.self_bill_agreed_at ? 'Self-billing agreed ' + fdatey(p.self_bill_agreed_at.slice(0, 10)) : '<span style="color:#9b1f1f">No self-billing agreement</span>'}${s.vat_number ? ' · VAT ' + esc(s.vat_number) : ''}</div></td>
          <td>${esc(s.statement_no || 'Not issued')}${s.paid_at ? `<div class="muted small">paid ${fdatey(s.paid_at.slice(0, 10))}</div>` : ''}</td><td>${(s.lines || []).length}</td><td>${money(s.subtotal)}</td><td>${Number(s.vat) ? money(s.vat) : '–'}</td><td><b>${money(s.total)}</b></td>
          <td style="text-align:right"><button class="sm ghost" data-act="st-view" data-id="${s.id}">View</button></td></tr>`; }).join('')}</table>` : ''}</div>`; }).join('') || ''}`;
}
function statementHtml(D, s) {
  const p = D.people.find(x => x.id === s.interpreter_id) || {}, run = D.runs.find(r => r.id === s.pay_run_id) || {};
  return `<img src="${LOGO}" alt="ClickBSL"><h1>Self-billed invoice ${esc(s.statement_no || '(draft)')}</h1>
    <div class="muted">Issued ${s.issued_at ? fdatey(s.issued_at.slice(0, 10)) : 'not yet'} · Sessions ${fdatey(run.period_start)} – ${fdatey(run.period_end)}</div>
    <div class="box"><div><b>Supplier</b><br>${esc(pname(D, s.interpreter_id))}<br>${esc(p.email || '')}${s.vat_number ? '<br>VAT no. ' + esc(s.vat_number) : ''}</div>
      <div><b>Customer</b><br>ClickBSL<br>clickbsl.com</div></div>
    <table><tr><th>Date</th><th>Reference</th><th>Service</th><th>Time</th><th>Billed</th><th>Miles</th><th class="r">Amount</th></tr>
    ${(s.lines || []).map(l => `<tr><td>${fdatey(l.date)}</td><td>${esc(l.reference || '')}</td><td>${esc(svc(l.service))}</td><td>${l.start_time ? esc(l.start_time) + '–' + esc(l.end_time || '') : ''}</td><td>${hmin(l.minutes)}</td><td>${l.miles ? esc(l.miles) : ''}</td><td class="r">${money(l.amount)}</td></tr>`).join('')}
    <tr class="tot"><td colspan="6">Net</td><td class="r">${money(s.subtotal)}</td></tr>
    ${Number(s.vat) ? `<tr class="tot"><td colspan="6">VAT</td><td class="r">${money(s.vat)}</td></tr>` : ''}
    <tr class="tot"><td colspan="6">Total payable</td><td class="r">${money(s.total)}</td></tr></table>
    <div class="note">This invoice was issued by ClickBSL on behalf of the supplier under a self-billing agreement. Please don't issue your own invoice for these sessions.${s.vat_number ? ' The VAT shown is your output tax due to HMRC.' : ''} Amounts include mileage and recharged expenses where they apply.</div>`;
}

// ---------- 4. Access to Work ----------
function atwView(D) {
  const m = S.ui.amonth || lastMonth(), a = monthStart(m), z = monthEnd(m);
  const accts = D.funding.filter(f => f.funding_type === 'atw');
  const rowsFor = f => D.ledger.filter(l => l.entry_type === 'charge' && l.funding_id === f.id && l.status !== 'void' && l.entry_date >= a && l.entry_date <= z).sort((x, y) => x.entry_date < y.entry_date ? -1 : 1);
  return `<div class="row" style="justify-content:space-between;align-items:flex-end"><h1 style="margin:0">Access to Work</h1>
    <div class="row"><label class="small">Claim month <input type="month" value="${m}" data-change="amonth"></label><button class="sm sec" data-act="atw-csv">Export month CSV</button></div></div>
  <div class="card" style="margin-top:12px">${accts.length ? `<table><tr><th>Client</th><th>Award</th><th>Used</th><th>End date</th><th>${monthName(m)}</th><th></th></tr>
    ${accts.map(f => { const rs = rowsFor(f), al = fundAlert(f); return `<tr><td><b>${esc(f.holder_name || '')}</b><div class="muted small">${esc(f.atw_reference ? 'ATW ' + f.atw_reference : f.reference)}</div></td>
      <td>${money(f.award_amount)}</td><td style="min-width:140px"><div class="bar"><i style="width:${funded(f)}%;background:${funded(f) >= 90 ? '#d43b3b' : '#004899'}"></i></div><div class="small muted">${money(f.amount_remaining)} left</div></td>
      <td>${fdatey(f.end_date)}${al ? `<div>${badge(al === 'ending' ? 'pending' : al).replace('Pending', 'Ending soon')}</div>` : ''}</td>
      <td>${rs.length} session${rs.length === 1 ? '' : 's'}<div class="muted small">${money(rs.reduce((s, l) => s + Number(l.amount), 0))}</div></td>
      <td style="text-align:right">${rs.length ? `<button class="sm" data-act="atw-sheet" data-id="${f.id}">Claim sheet</button>` : ''}</td></tr>`; }).join('')}</table>`
    : '<div class="empty">No Access to Work accounts yet.</div>'}
  <p class="muted small">The claim sheet lists each session's date, times, hours and cost for the client's Access to Work claim form. Amounts are before VAT; the invoice shows the VAT.</p></div>`;
}

// ---------- Settings ----------
function settingsView(D) {
  const f = FIN();
  return `<h1>Finance settings</h1><div class="card"><div class="grid g2">
    <label class="small">VAT on client invoices (%)<br><input id="fs-vat" type="number" min="0" step="0.5" value="${esc(f.vat_rate ?? 20)}"></label>
    <label class="small">Payment terms (days)<br><input id="fs-terms" type="number" min="0" value="${esc(f.payment_terms_days ?? 30)}"></label>
    <label class="small">VAT on self-billed invoices for VAT-registered interpreters (%)<br><input id="fs-sbvat" type="number" min="0" step="0.5" value="${esc(f.self_bill_vat_rate ?? 20)}"></label>
    <label class="small">CRM user ID for sending invoices <span class="muted">(Settings → My staff in the CRM)</span><br><input id="fs-user" value="${esc(f.crm_user_id || '')}" placeholder="Leave blank to send from the CRM by hand"></label>
    <label class="small" style="grid-column:1/-1">Note printed on every invoice<br><input id="fs-note" style="width:100%" value="${esc(f.invoice_note || '')}"></label></div>
    <div style="margin-top:12px"><button data-act="fs-save">Save settings</button></div>
    <p class="muted small">Check the VAT rate with your accountant. It's applied to new invoices only. Interpreters' VAT numbers are set on the Bookings page (Edit interpreter).</p></div>`;
}

async function fn(body) {
  const { data, error } = await sb.functions.invoke('finance-crm', { body });
  if (error) { let m = error.message; try { const j = await error.context.json(); m = j.error || m; } catch (_) { /* keep */ } throw new Error(m); }
  if (data && data.error) throw new Error(data.error);
  return data;
}

async function ACT(act, t) {
  const D = S.data;
  if (act === 'ftab') { S.ui.ftab = t.dataset.t; return draw(); }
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
    t.disabled = true;
    try {
      const r = await fn(act === 'inv-refresh' ? { action: 'refresh' } : { action: act === 'inv-push' ? 'push' : 'send', invoice_id: t.dataset.id });
      await load();
      return flash(act === 'inv-refresh' ? `Checked ${r.checked} invoice${r.checked === 1 ? '' : 's'}: ${r.changed} changed.` : act === 'inv-push' ? 'Invoice created in the CRM as a draft.' : 'Invoice sent.');
    } catch (e) { t.disabled = false; await load(); return flash(e.message, true); }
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
    if (!confirm('Void this invoice? Its sessions go back to "Ready to invoice".')) return;
    try { await fn({ action: 'void', invoice_id: t.dataset.id }); await load(); return flash('Invoice voided. Its sessions are back in Ready to invoice.'); }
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

  if (act === 'fs-save') {
    const v = id => root.querySelector('#' + id).value.trim();
    const value = { ...FIN(), vat_rate: Number(v('fs-vat') || 0), payment_terms_days: Number(v('fs-terms') || 30), self_bill_vat_rate: Number(v('fs-sbvat') || 0), crm_user_id: v('fs-user') || null, invoice_note: v('fs-note') };
    const { error } = await sb.from('app_settings').update({ value }).eq('key', 'finance');
    if (error) return flash(error.message, true);
    await load(); return flash('Finance settings saved.');
  }
}
