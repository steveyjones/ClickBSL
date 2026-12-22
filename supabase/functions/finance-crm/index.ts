// Finance <-> CRM invoices. Finance/admin only, except "refresh" (status read-back, also run hourly by cron).
//   { action: "push",      invoice_id }  create the draft invoice in the CRM (Xero picks it up from there)
//   { action: "update",    invoice_id }  re-save the CRM draft after the invoice was changed in Finance (public.save_invoice); drafts only
//   { action: "send",      invoice_id }  email it from the CRM (needs app_settings.finance.crm_user_id)
//   { action: "mark_paid", invoice_id, mode?, note? }  record a manual payment on the CRM invoice (syncs to Xero)
//   { action: "void",      invoice_id }  void in the CRM first, then here (charges go back to "ready to invoice"); if the CRM fails, nothing changes and the user sees why
//   { action: "refresh",   invoice_id? } read status / amount paid back from the CRM
//   { action: "monthly_run" }            (cron, 1st of the month) put new drafts in the CRM and email finance a summary; at most once every 6 hours
//   { action: "health_alert" }           (nightly health check) email the latest problems to finance, once per check; reads them from the database, never from the request
//   { action: "sync_products" }          make each CRM product's price match the Finance → Prices tab (creates the price if missing)
//   { action: "atw_run" }                (cron, 1st and 15th of the month: periods are 1st–14th and 15th–month end) put new Access to Work drafts in the CRM and email finance which are ready and which are held; at most once every 6 hours
// Access to Work invoices: "send" re-runs the check (atw_check_invoice) and refuses while it finds problems, unless finance overrode it with a reason.
// After a successful send, the award's manager gets a one-off heads-up that Access to Work will email them to confirm the claim.
//   { action: "atw_renumber" }           (finance) give Access to Work drafts already in the CRM George's number, e.g. INV-034-A-1-Dec
//   { action: "atw_relayout" }           re-save Access to Work drafts in the CRM from their lines (hourly rate x billed hours; picks up sessions added to a draft; drafts only)
//   { action: "manager_headsup", invoice_id }  send that heads-up by hand (for an AtW invoice sent another way)
// Finance sends set invoices.sent_from_finance; the hourly refresh emails finance if an AtW invoice turns up sent without it.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const LOC = "igY5C7yCUh8I0RGTFMWz";
const API = "https://services.leadconnectorhq.com";
const URL_ = Deno.env.get("SUPABASE_URL")!;
const db = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function crm(method: string, path: string, body?: unknown) {
  const res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(res.status === 401 && /scope/i.test(text) ? "The CRM connection is missing a permission (Settings → Private Integrations → ClickBSL → Scopes)." : `CRM ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
const SVC: Record<string, string> = { onsite: "In-person", remote: "Remote video", on_demand: "On-demand video" };
const hm = (m: number) => !m ? "" : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
const dt = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const month = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric" });

// One invoice line per session in the layout Access to Work expects: who did it, the day, hours at the rate.
// Mileage, travel time and expenses go on their own lines. Sessions show as rate x billed hours where that gives the exact charge, else qty 1, so totals always match the ledger.
const UNIT: Record<string, string> = { half_day: "half day", full_day: "full day", appointment: "appointment" };
const money2 = (n: number) => `£${n.toFixed(2)}`;
const hrsTxt = (m: number) => { const h = Math.round(m / 60 * 100) / 100; return `${h} hr${h === 1 ? "" : "s"}`; };
// Show a session as hourly rate x billed hours (price = rate, quantity = hours) when that reproduces the charge exactly;
// otherwise (flat charges, odd amounts) keep it as one line at quantity 1.
function perHour(it: { name: string; description: string; amount: number }, rate: number, hours: number) {
  const q = Math.round(hours * 100) / 100;
  if (rate > 0 && q > 0 && Math.abs(Math.round(rate * q * 100) / 100 - it.amount) < 0.005) return { ...it, amount: rate, qty: q };
  return it;
}
function sessionAsRate(l: any, it: { name: string; description: string; amount: number }) {
  const mins = Number(l.minutes || 0);
  if (!mins) return it;
  const m = String(l.description || "").match(/at £([\d.]+)\/hr(?:\s*x\s*(\d+)\s*interpreters?)?/i);
  const n = m && m[2] ? Number(m[2]) : 1;
  if (m) return perHour(it, Number(m[1]), mins / 60 * n);
  return perHour(it, Math.round(it.amount / (mins / 60) * 100) / 100, mins / 60);
}
// What the invoice line calls the person who did the session (bookings.support_type)
const ROLE: Record<string, string> = { interpreter: "BSL interpreter", csw: "Communication support worker", note_taker: "Electronic note-taker" };
// atw: on Access to Work invoices a late cancellation is shown as an ordinary session line, with no cancellation wording
// (Sabrina, 18 Dec 2026: Access to Work queries cancellation charges). The amount is unchanged.
function lineItems(l: any, atw = false): { name: string; description: string; amount: number; qty?: number }[] {
  // typed by hand, or a session whose line was changed in Finance: exactly what was typed, with the date
  if (l.hand || l.edited) return [{ name: [l.text, l.date && dt(l.date)].filter(Boolean).join(" · "), description: l.unit === "hours" ? hrsTxt(Number(l.qty) * 60) : "", amount: Number(l.price), qty: Number(l.qty) }];
  const role = ROLE[l.support_type] ?? "BSL interpreter";
  const who = l.worker ? ` – ${l.worker}` : "";
  const when = [l.ts_start && l.ts_end ? `${l.ts_start}–${l.ts_end}` : l.start_time, SVC[l.service]].filter(Boolean).join(" · ");
  const tail = [l.reference, l.deaf_person && `for ${l.deaf_person}`].filter(Boolean).join(" · ");
  const amount = Number(l.amount);
  if (l.adjustment) return [{ name: `Adjustment · ${dt(l.date)}`, description: [l.description, l.reference].filter(Boolean).join(" · "), amount }];
  if (l.late_cancel && atw) return [{ name: `${role}${who} · ${dt(l.date)}`, description: [when, hm(l.minutes) && `${hm(l.minutes)} billed`, tail].filter(Boolean).join(" · "), amount }].map((it) => sessionAsRate({ ...l, description: "" }, it));
  if (l.late_cancel) return [{ name: `Late cancellation${who} · ${dt(l.date)}`, description: [when, tail].filter(Boolean).join(" · "), amount }];
  const q = l.quote;
  const fallback = [{ name: `${role}${who} · ${dt(l.date)}`,
    description: [when, hm(l.minutes) && `${hm(l.minutes)} billed`, tail, l.description && !/^Charge: \d+ min$/.test(l.description) ? l.description.replace(/^Charge: \d+ min,?\s*/, "incl. ") : ""].filter(Boolean).join(" · "), amount }];
  if (!q) return fallback.map((it) => sessionAsRate(l, it));
  const time = Number(q.client_time || 0), rate = Number(q.client_rate || 0), unit = q.client_unit || "hourly", mins = Number(q.billable ?? l.minutes ?? 0);
  const prem = q.client_premium ? ` incl. ${q.client_premium_pct ? `+${q.client_premium_pct}% ` : ""}${String(q.client_premium).replace(/_/g, " ")}` : "";
  const basis = unit === "per_minute" ? `${mins} min${rate ? ` at £${rate}/min` : ""}`
    : UNIT[unit] ? `${UNIT[unit]} (${hrsTxt(mins)})` : `${hrsTxt(mins)}${rate ? ` at ${money2(rate)}/hr` : ""}`;
  const out: { name: string; description: string; amount: number; qty?: number }[] = [{ name: `${role}${who} · ${dt(l.date)}`, description: [`${basis}${prem}`, when, tail].filter(Boolean).join(" · "), amount: time }];
  for (const [k, label] of [["client_mileage", "Mileage"], ["client_travel", "Travel time"], ["client_expenses", "Expenses"]]) {
    const v = Number(q[k] || 0);
    if (v) out.push({ name: `${label} · ${dt(l.date)}`, description: [l.worker, l.reference].filter(Boolean).join(" · "), amount: v });
  }
  const sum = out.reduce((s, x) => s + x.amount, 0);
  if (Math.abs(sum - amount) >= 0.005) return fallback.map((it) => sessionAsRate(l, it));
  if (unit === "hourly" && rate && !prem) out[0] = perHour(out[0], rate, mins / 60);
  return out;
}

async function finance() { const { data } = await db.from("app_settings").select("value").eq("key", "finance").maybeSingle(); return data?.value ?? {}; }

// The CRM only takes phone numbers in international (E.164) form, e.g. +447700900123.
// UK numbers are usually typed as 07700 900123 or 020 8064 0192, so turn those into +44 form.
// Anything we can't make sense of is left off the invoice rather than failing it.
function toE164(raw: unknown): string {
  let d = String(raw ?? "").trim();
  if (!d) return "";
  const plus = d.startsWith("+");
  d = d.replace(/\(0\)/g, "").replace(/\D/g, "");
  if (!d) return "";
  if (plus) return /^[1-9]\d{7,14}$/.test(d) ? "+" + d : "";
  if (d.startsWith("00")) { d = d.slice(2); return /^[1-9]\d{7,14}$/.test(d) ? "+" + d : ""; }
  if (d.startsWith("44") && d.length >= 12 && d.length <= 13) return "+" + d;
  if (d.startsWith("0") && (d.length === 11 || d.length === 10)) return "+44" + d.slice(1);
  if (/^7\d{9}$/.test(d)) return "+44" + d;
  return "";
}

// "Name, 1 High Street, London N1 1AA" -> the CRM's address parts (the organisation's own name is already on the invoice)
function addressParts(raw: unknown, name: string) {
  const parts = String(raw ?? "").split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
  if (parts[0]?.toLowerCase() === name.toLowerCase()) parts.shift();
  if (!parts.length) return undefined;
  const last = parts[parts.length - 1], pc = last.match(/[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i);
  if (pc) { parts.pop(); const rest = last.slice(0, pc.index).trim(); if (rest) parts.push(rest); }
  const city = parts.length > 1 ? parts.pop() : undefined;
  return { addressLine1: parts.join(", "), ...(city ? { city } : {}), countryCode: "GB", ...(pc ? { postalCode: pc[0].toUpperCase() } : {}) };
}

async function contactFor(inv: any): Promise<{ id: string; name: string; email: string; phone: string; company?: string; address?: Record<string, string> }> {
  let p: any = null;
  if (inv.person_id) ({ data: p } = await db.from("people").select("*").eq("id", inv.person_id).maybeSingle());
  const email = inv.payer_email || p?.email;
  if (!email) throw new Error("No invoice email for this payer. Add one to their funding account or organisation.");
  let id = p?.ghl_contact_id as string | undefined;
  if (!id) {
    const f = await crm("GET", `/contacts/search/duplicate?locationId=${LOC}&email=${encodeURIComponent(email)}`).catch(() => ({}));
    id = f?.contact?.id;
  }
  if (!id) {
    const r = await crm("POST", "/contacts/upsert", { locationId: LOC, country: "GB", email, firstName: p?.first_name || inv.payer_name, lastName: p?.last_name || undefined, companyName: inv.payer_kind === "organisation" || inv.payer_kind === "contract" ? inv.payer_name : undefined, source: "ClickBSL finance" });
    id = r?.contact?.id;
  }
  if (!id) throw new Error("Couldn't find or create the CRM contact for " + email);
  const name = inv.payer_kind === "organisation" || inv.payer_kind === "contract" ? inv.payer_name : (p ? `${p.first_name || ""} ${p.last_name || ""}`.trim() : inv.payer_name);
  let address;
  if (inv.organisation_id) {
    const { data: o } = await db.from("organisations").select("name, billing_address").eq("id", inv.organisation_id).maybeSingle();
    address = addressParts(o?.billing_address, o?.name || "");
  } else if (inv.person_id && inv.payer_kind === "atw") {
    // Access to Work wants the client's home address on the invoice (staff-only table)
    const { data: h } = await db.from("client_home_addresses").select("address_line, postcode").eq("person_id", inv.person_id).maybeSingle();
    if (h?.address_line) address = { addressLine1: h.address_line, postalCode: h.postcode || "", countryCode: "GB" };
  }
  return { id, name: name || inv.payer_name || email, email, address, phone: toE164(p?.phone), company: inv.payer_kind === "organisation" || inv.payer_kind === "contract" ? inv.payer_name : undefined };
}

// What the CRM invoice says, worked out from ours. Used to create it and to re-save a draft that was changed.
async function crmInvoice(inv: any, cfg: any) {
  const c = await contactFor(inv);
  const vat = Number(cfg.vat_rate || 0);
  const taxes = vat > 0 ? [{ _id: "uk-vat-" + vat, name: "VAT", rate: vat, calculation: "exclusive", description: `VAT ${vat}%` }] : undefined;
  const items = (inv.lines || []).flatMap((l: any) => lineItems(l, inv.payer_kind === "atw")).map((it: any) => ({ ...it, qty: it.qty ?? 1, currency: "GBP", type: "one_time", ...(taxes ? { taxes } : {}) }));
  const bank = String(cfg.bank_details || "").trim();
  const lines = (t: unknown) => String(t).split(/\r?\n/).map(esc).join("<br>");
  const notes = [inv.notes && `${lines(inv.notes)}<br>`, cfg.invoice_note, inv.po_number && `PO number: ${esc(inv.po_number)}`, inv.atw_reference && `Access to Work reference: ${inv.atw_reference}`,
    (inv.lines || []).some((l: any) => l.date) && `Sessions ${dt(inv.period_start)} – ${dt(inv.period_end)}.`,
    bank && `<br><b>Pay by bank transfer</b><br>${lines(bank)}`,
    cfg.company_number && `<br><small>${esc(cfg.legal_name || "ClickBSL Limited")} · Registered in England and Wales · Company number ${String(cfg.company_number).replace(/[^0-9A-Za-z]/g, "")}</small>`].filter(Boolean).join("<br>");
  return {
    altId: LOC, altType: "location", name: inv.payer_kind === "atw" ? `ClickBSL – ${inv.payer_name} – ${dt(inv.period_start)} to ${dt(inv.period_end)}` : `ClickBSL – ${inv.payer_name} – ${month(inv.period_end)}`, title: "INVOICE",
    currency: "GBP", items, discount: { type: "percentage", value: 0 }, termsNotes: `<p>${notes}</p>`,
    contactDetails: { id: c.id, name: c.name, email: c.email, ...(c.phone ? { phoneNo: c.phone } : {}), ...(c.company ? { companyName: c.company } : {}), ...(c.address ? { address: c.address } : {}) },
    issueDate: inv.issue_date, dueDate: inv.due_date,
  };
}

// Re-save a draft in the CRM so it matches Finance. Number and business details stay as they are. The totals must agree afterwards.
// The CRM fixes who a draft is emailed to when it's created and ignores a change to it, so after a change of invoice email
// the draft is replaced: a new one is made, the old one deleted (a number can't be on two), then the new one takes its number.
async function updateDraft(inv: any) {
  const r = await crm("GET", `/invoices/${inv.crm_invoice_id}?altId=${LOC}&altType=location`);
  if (r.status !== "draft") throw new Error(`The CRM copy is no longer a draft (it's ${r.status}), so it wasn't changed`);
  const { items, ...rest } = await crmInvoice(inv, await finance());
  // the name on a draft can be different on purpose (e.g. a client whose name is changing), so keep it
  if (r.contactDetails?.name && inv.payer_kind === "atw") rest.contactDetails.name = r.contactDetails.name;
  // and keep an address typed on the draft in the CRM when we hold none for this client
  if (!rest.contactDetails.address && r.contactDetails?.address?.addressLine1) rest.contactDetails.address = r.contactDetails.address;
  let id = inv.crm_invoice_id;
  const number = inv.invoice_number || r.invoiceNumber, to = rest.contactDetails.email;
  const sentTo = (r.sentTo?.email ?? []).map((e: string) => e.toLowerCase());
  if (sentTo.length !== 1 || sentTo[0] !== to.toLowerCase()) {
    const n = await crm("POST", "/invoices/", { ...rest, items, businessDetails: r.businessDetails, sentTo: { email: [to] }, liveMode: r.liveMode ?? true });
    const { error } = await db.from("invoices").update({ crm_invoice_id: n._id }).eq("id", inv.id);
    if (error) { await crm("DELETE", `/invoices/${n._id}?altId=${LOC}&altType=location`); throw error; }
    id = n._id;
    await crm("DELETE", `/invoices/${inv.crm_invoice_id}?altId=${LOC}&altType=location`);
  }
  const u = await crm("PUT", `/invoices/${id}`, { ...rest, invoiceItems: items, invoiceNumber: number, invoiceNumberPrefix: r.invoiceNumberPrefix || "INV-", businessDetails: r.businessDetails, liveMode: r.liveMode ?? true });
  if (Math.abs(Number(u.total) - Number(inv.total)) > 0.005) throw new Error(`The CRM total (£${u.total}) doesn't match this invoice (£${inv.total})`);
  await db.from("invoices").update({ crm_stale: false, crm_error: null, synced_at: new Date().toISOString() }).eq("id", inv.id).eq("edited_at", inv.edited_at);
  return { updated: true, total: u.total };
}

// A hand-made invoice that isn't Access to Work is numbered like the first college invoice: running number, then month (057-Dec).
// The CRM's own counter can repeat a number that's been used, so take the next free one.
async function handNumber(inv: any) {
  const r = await crm("GET", `/invoices/${inv.crm_invoice_id}?altId=${LOC}&altType=location`);
  if (r.status !== "draft") return null;
  const seqOf = (s: unknown) => { const m = String(s ?? "").match(/^\D*(\d+)/); return m ? parseInt(m[1], 10) : NaN; };
  const { data: others } = await db.from("invoices").select("invoice_number").not("invoice_number", "is", null).neq("id", inv.id);
  const used = new Set((others ?? []).map((o: any) => seqOf(o.invoice_number)).filter((n: number) => Number.isFinite(n)));
  let seq = seqOf(r.invoiceNumber);
  if (!Number.isFinite(seq) || used.has(seq)) seq = Math.max(0, ...used) + 1;
  const num = `${String(seq).padStart(3, "0")}-${new Date(inv.period_end + "T12:00:00Z").toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }).slice(0, 3)}`;
  const { items, ...rest } = await crmInvoice(inv, await finance());
  const u = await crm("PUT", `/invoices/${inv.crm_invoice_id}`, { ...rest, invoiceItems: items, invoiceNumber: num, invoiceNumberPrefix: r.invoiceNumberPrefix || "INV-", businessDetails: r.businessDetails, liveMode: r.liveMode ?? true });
  const n = String(u.invoiceNumber ?? num);
  await db.from("invoices").update({ invoice_number: n }).eq("id", inv.id);
  return n;
}

async function push(inv: any) {
  if (inv.crm_invoice_id) return { already: true };
  if (inv.status === "void") throw new Error("This invoice is void");
  const cfg = await finance();
  const settings = await crm("GET", `/invoices/settings?altId=${LOC}&altType=location`);
  const { items, ...rest } = await crmInvoice(inv, cfg);
  const body = { ...rest, items, businessDetails: settings.businessDetails, sentTo: { email: [rest.contactDetails.email] }, liveMode: true };
  const r = await crm("POST", "/invoices/", body);
  await db.from("invoices").update({ crm_invoice_id: r._id, invoice_number: r.invoiceNumber ? String(r.invoiceNumber) : null, crm_error: null, crm_stale: false, synced_at: new Date().toISOString() }).eq("id", inv.id);
  let number = r.invoiceNumber;
  if (inv.payer_kind === "atw") {
    try { number = (await atwRenumber({ ...inv, crm_invoice_id: r._id })).invoice_number ?? number; }
    catch (e) { console.error("atw renumber", inv.id, (e as Error).message); }
  } else if (inv.hand_made) {
    try { number = (await handNumber({ ...inv, crm_invoice_id: r._id })) ?? number; }
    catch (e) { console.error("hand-made number", inv.id, (e as Error).message); }
  }
  return { crm_invoice_id: r._id, invoice_number: number, total: r.total };
}

// Access to Work invoice numbers in George's layout: INV-034-A-1-Dec, INV-044-A-2-Dec.
// 034 = the CRM's own running number (3 digits), A = Access to Work,
// 1 or 2 = which half of the month (1 = 1st–14th, 2 = 15th–month end, by the last session date), Dec = month of the last session.
function atwNumberFor(inv: any, seq: unknown): string | null {
  const n = parseInt(String(seq ?? "").replace(/^\D*/, ""), 10);
  if (!Number.isFinite(n) || !inv.period_end) return null;
  const end = new Date(inv.period_end + "T12:00:00Z");
  const half = end.getUTCDate() <= 14 ? 1 : 2;
  const mon = end.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }).slice(0, 3);
  return `${String(n).padStart(3, "0")}-A-${half}-${mon}`;
}

// Re-save a draft CRM invoice with its Access to Work number (the CRM shows it with its INV- prefix).
async function atwRenumber(inv: any) {
  if (inv.payer_kind !== "atw" || !inv.crm_invoice_id) return { skipped: true };
  const r = await crm("GET", `/invoices/${inv.crm_invoice_id}?altId=${LOC}&altType=location`);
  if (r.status !== "draft") return { skipped: "not a draft in the CRM" };
  const cur = String(r.invoiceNumber ?? "");
  // The CRM's own counter can repeat a number already used by an AtW invoice (they were renumbered), so the 3-digit part must be unused
  const { data: others } = await db.from("invoices").select("id, invoice_number, created_at").not("invoice_number", "is", null).neq("id", inv.id);
  const seqOf = (s: unknown) => { const m = String(s ?? "").match(/^\D*(\d+)/); return m ? parseInt(m[1], 10) : NaN; };
  const used = new Set((others ?? []).map((o: any) => seqOf(o.invoice_number)).filter((n: number) => Number.isFinite(n)));
  // an already-numbered invoice keeps its number unless an older invoice has it
  const usedBefore = new Set((others ?? []).filter((o: any) => o.created_at < inv.created_at).map((o: any) => seqOf(o.invoice_number)));
  if (/-A-[12]-[A-Z][a-z]{2}$/.test(cur) && !usedBefore.has(seqOf(cur))) {
    if (inv.invoice_number !== cur) await db.from("invoices").update({ invoice_number: cur }).eq("id", inv.id);
    return { invoice_number: cur, already: true };
  }
  let seq = seqOf(cur);
  if (!Number.isFinite(seq) || used.has(seq)) seq = Math.max(0, ...used) + 1;
  const num = atwNumberFor(inv, seq);
  if (!num) return { skipped: "no number" };
  const cd = r.contactDetails || {};
  const body: any = {
    altId: LOC, altType: "location", name: r.name, title: r.title || "INVOICE", currency: r.currency || "GBP",
    invoiceNumber: num, invoiceNumberPrefix: r.invoiceNumberPrefix || "INV-",
    businessDetails: r.businessDetails, termsNotes: r.termsNotes, discount: r.discount || { type: "percentage", value: 0 },
    contactDetails: { id: cd.id, name: cd.name, email: cd.email, ...(toE164(cd.phoneNo) ? { phoneNo: toE164(cd.phoneNo) } : {}), ...(cd.companyName ? { companyName: cd.companyName } : {}), ...(cd.address?.addressLine1 ? { address: cd.address } : {}) },
    invoiceItems: (r.invoiceItems || []).map((it: any) => ({ name: it.name, description: it.description, currency: it.currency || "GBP", amount: it.amount, qty: it.qty, type: "one_time", ...(it.taxes?.length ? { taxes: it.taxes } : {}) })),
    issueDate: String(r.issueDate).slice(0, 10), dueDate: String(r.dueDate).slice(0, 10), liveMode: r.liveMode ?? true,
  };
  const u = await crm("PUT", `/invoices/${inv.crm_invoice_id}`, body);
  if (Math.abs(Number(u.total) - Number(r.total)) > 0.005) throw new Error(`Total changed while renumbering (${r.total} → ${u.total})`);
  await db.from("invoices").update({ invoice_number: String(u.invoiceNumber ?? num), synced_at: new Date().toISOString() }).eq("id", inv.id);
  return { invoice_number: String(u.invoiceNumber ?? num) };
}

async function syncProducts() {
  const { data: row } = await db.from("app_settings").select("value").eq("key", "products").maybeSingle();
  const P = row?.value ?? {}; const out: Record<string, string> = {}; let changed = false;
  for (const [k, p] of Object.entries<any>(P)) {
    if (!p.crm_product_id) { out[k] = "no CRM product linked"; continue; }
    const type = p.kind === "plan" ? "recurring" : "one_time";
    const body: any = { name: `${p.label} – £${Number(p.price).toFixed(2)}${type === "recurring" ? " a month" : ""}`, type, currency: "GBP", amount: Number(p.price), locationId: LOC,
      description: p.kind === "plan" ? `${p.minutes ?? "TBC"} minutes a month` : `${p.minutes} minutes` };
    if (type === "recurring") body.recurring = { interval: "month", intervalCount: 1 };
    const list = await crm("GET", `/products/${p.crm_product_id}/price?locationId=${LOC}`);
    const prices: any[] = list.prices ?? list.data ?? [];
    const cur = prices.find((x) => x._id === p.crm_price_id) ?? prices.find((x) => x.type === type);
    if (!cur) {
      const r = await crm("POST", `/products/${p.crm_product_id}/price`, body);
      p.crm_price_id = r._id; changed = true; out[k] = "price created";
    } else if (Number(cur.amount) !== Number(p.price) || cur.name !== body.name || (cur.description || "") !== (body.description || "")) {
      await crm("PUT", `/products/${p.crm_product_id}/price/${cur._id}`, body);
      if (p.crm_price_id !== cur._id) { p.crm_price_id = cur._id; changed = true; }
      out[k] = "price updated";
    } else {
      if (p.crm_price_id !== cur._id) { p.crm_price_id = cur._id; changed = true; }
      out[k] = "already matches";
    }
  }
  if (changed) await db.from("app_settings").update({ value: P }).eq("key", "products");
  return out;
}

async function monthlyRun() {
  const cfg = await finance();
  if (cfg.last_monthly_run && Date.now() - new Date(cfg.last_monthly_run).getTime() < 6 * 3600e3) return { skipped: "ran recently" };
  await db.from("app_settings").update({ value: { ...cfg, last_monthly_run: new Date().toISOString() } }).eq("key", "finance");
  const { data: drafts } = await db.from("invoices").select("*").eq("status", "draft").is("crm_invoice_id", null);
  let ok = 0; const fails: string[] = [];
  for (const inv of drafts ?? []) {
    try { await push(inv); ok++; } catch (e) { fails.push(`${inv.payer_name}: ${(e as Error).message}`); await db.from("invoices").update({ crm_error: String((e as Error).message).slice(0, 500) }).eq("id", inv.id); }
  }
  const { data: all } = await db.from("invoices").select("payer_name,total,status").eq("status", "draft");
  const { data: noMail } = await db.rpc("finance_missing_emails");
  const total = (all ?? []).reduce((s, i) => s + Number(i.total), 0);
  const html = `<p>Hi,</p><p>Last month's invoices are ready to check in <b>Finance → Invoices</b>.</p>
    <p><b>${(all ?? []).length} draft invoice${(all ?? []).length === 1 ? "" : "s"}</b>, £${total.toFixed(2)} in total (incl. VAT).</p>
    ${(all ?? []).length ? "<ul>" + (all ?? []).map((i) => `<li>${i.payer_name}: £${Number(i.total).toFixed(2)}</li>`).join("") + "</ul>" : ""}
    ${fails.length ? `<p><b>Couldn't put these in the CRM:</b></p><ul>${fails.map((f) => `<li>${f}</li>`).join("")}</ul>` : ""}
    ${(noMail ?? []).length ? `<p><b>Not invoiced (no invoice email):</b> ${(noMail as string[]).join(", ")}. Add an email on their funding account or organisation, then create them from Ready to invoice.</p>` : ""}
    <p>Nothing has been sent to clients. Check each one, then press Send.</p><p>— ClickBSL</p>`;
  const sent: string[] = [];
  for (const email of (cfg.notify_emails ?? []) as string[]) {
    try {
      let id = (await crm("GET", `/contacts/search/duplicate?locationId=${LOC}&email=${encodeURIComponent(email)}`).catch(() => ({})))?.contact?.id;
      if (!id) id = (await crm("POST", "/contacts/upsert", { locationId: LOC, email, source: "ClickBSL finance notifications" }))?.contact?.id;
      if (!id) continue;
      await crm("POST", "/conversations/messages", { type: "Email", contactId: id, subject: `ClickBSL: ${(all ?? []).length} invoice${(all ?? []).length === 1 ? "" : "s"} ready to check`, html });
      sent.push(email);
    } catch (e) { console.error("notify", email, (e as Error).message); }
  }
  return { pushed: ok, failed: fails.length, drafts: (all ?? []).length, notified: sent };
}

async function emailStaff(subject: string, html: string) {
  const cfg = await finance(); const sent: string[] = [];
  for (const email of (cfg.notify_emails ?? []) as string[]) {
    try {
      let id = (await crm("GET", `/contacts/search/duplicate?locationId=${LOC}&email=${encodeURIComponent(email)}`).catch(() => ({})))?.contact?.id;
      if (!id) id = (await crm("POST", "/contacts/upsert", { locationId: LOC, email, source: "ClickBSL finance notifications" }))?.contact?.id;
      if (!id) continue;
      await crm("POST", "/conversations/messages", { type: "Email", contactId: id, subject, html });
      sent.push(email);
    } catch (e) { console.error("notify", email, (e as Error).message); }
  }
  return sent;
}

async function healthAlert() {
  const { data: h } = await db.from("system_health").select("*").eq("ok", false).is("alerted_at", null)
    .gte("checked_at", new Date(Date.now() - 2 * 3600e3).toISOString()).order("checked_at", { ascending: false }).limit(1).maybeSingle();
  if (!h) return { skipped: "nothing to report" };
  await db.from("system_health").update({ alerted_at: new Date().toISOString() }).eq("id", h.id);
  const esc = (x: unknown) => String(x ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
  const items = (h.problems as any[]).map((p) => `<li><b>${esc(p.area)}</b> (${esc(p.count)}): ${esc(p.detail)}</li>`).join("");
  const html = `<p>Hi,</p><p>The overnight ClickBSL check found ${(h.problems as any[]).length} thing${(h.problems as any[]).length === 1 ? "" : "s"} to look at:</p><ul>${items}</ul><p>Details are on the Management page (System health). This email only comes when something needs attention.</p><p>— ClickBSL</p>`;
  return { notified: await emailStaff("ClickBSL: overnight check found something to look at", html) };
}

const esc = (x: unknown) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

async function contactByEmail(email: string, extra: Record<string, unknown> = {}) {
  let id = (await crm("GET", `/contacts/search/duplicate?locationId=${LOC}&email=${encodeURIComponent(email)}`).catch(() => ({})))?.contact?.id;
  if (!id) id = (await crm("POST", "/contacts/upsert", { locationId: LOC, email, ...extra }))?.contact?.id;
  if (!id) throw new Error("Couldn't find or create the CRM contact for " + email);
  return id as string;
}

// One heads-up per invoice to the manager Access to Work will ask to confirm the claim
async function managerHeadsUp(inv: any) {
  if (inv.payer_kind !== "atw" || inv.manager_notified_at || !inv.funding_id) return { skipped: true };
  const { data: f } = await db.from("funding_accounts").select("manager_name, manager_email").eq("id", inv.funding_id).maybeSingle();
  if (!f?.manager_email) return { skipped: "no manager email" };
  const first = String(f.manager_name || "").trim().split(/\s+/)[0] || "there";
  const lines = (inv.lines || []).filter((l: any) => !l.adjustment);
  const mins = lines.reduce((s: number, l: any) => s + Number(l.minutes || 0), 0);
  const hours = mins ? `${hm(mins)}, ` : "";
  const client = esc(inv.payer_name);
  const html = `<p>Hi ${esc(first)},</p>
    <p>${client} is submitting an Access to Work claim for BSL support from ClickBSL, covering ${dt(inv.period_start)} to ${dt(inv.period_end)} (${hours}£${Number(inv.total).toFixed(2)}).</p>
    <p>Access to Work will email you to confirm the support took place. Please approve it when it arrives — it takes about 2 minutes, and the claim can't be paid until you do.</p>
    <p>Any questions, reply here.</p><p>ClickBSL</p>`;
  const id = await contactByEmail(f.manager_email, { name: f.manager_name || undefined, source: "ClickBSL Access to Work manager", tags: ["atw-manager"] });
  await crm("POST", "/conversations/messages", { type: "Email", contactId: id, subject: `Access to Work will email you about ${inv.payer_name}'s claim`, html });
  await db.from("invoices").update({ manager_notified_at: new Date().toISOString() }).eq("id", inv.id);
  return { notified: f.manager_email };
}

async function atwRun() {
  const cfg = await finance();
  if (cfg.last_atw_run && Date.now() - new Date(cfg.last_atw_run).getTime() < 6 * 3600e3) return { skipped: "ran recently" };
  await db.from("app_settings").update({ value: { ...cfg, last_atw_run: new Date().toISOString() } }).eq("key", "finance");
  const { data: drafts } = await db.from("invoices").select("*").eq("status", "draft").eq("payer_kind", "atw");
  const ready: string[] = [], held: string[] = [], fails: string[] = [];
  for (const inv of drafts ?? []) {
    const { data: iss } = await db.rpc("atw_check_invoice", { p_id: inv.id });
    const n = (iss ?? []) as string[];
    if (n.length && !inv.check_override) held.push(`<li><b>${esc(inv.payer_name)}</b> (£${Number(inv.total).toFixed(2)}): ${n.map(esc).join("; ")}</li>`);
    else ready.push(`<li>${esc(inv.payer_name)}: £${Number(inv.total).toFixed(2)}</li>`);
    if (!inv.crm_invoice_id) {
      try { await push(inv); } catch (e) { fails.push(`<li>${esc(inv.payer_name)}: ${esc((e as Error).message)}</li>`); await db.from("invoices").update({ crm_error: String((e as Error).message).slice(0, 500) }).eq("id", inv.id); }
    } else {
      try { await atwRenumber(inv); } catch (e) { console.error("atw renumber", inv.id, (e as Error).message); }
    }
  }
  if (!(drafts ?? []).length) return { drafts: 0 };
  const html = `<p>Hi,</p><p>The Access to Work invoices for the last half-month are in <b>Finance → Access to Work</b>.</p>
    ${ready.length ? `<p><b>Ready to send (${ready.length}):</b></p><ul>${ready.join("")}</ul>` : ""}
    ${held.length ? `<p><b>Needs fixing before it can go (${held.length}):</b></p><ul>${held.join("")}</ul>` : ""}
    ${fails.length ? `<p><b>Couldn't put these in the CRM:</b></p><ul>${fails.join("")}</ul>` : ""}
    <p>Nothing has been sent to clients. Check each one, then press Send. Managers get their heads-up email when you send.</p><p>— ClickBSL</p>`;
  const notified = await emailStaff(`ClickBSL: ${ready.length} Access to Work invoice${ready.length === 1 ? "" : "s"} ready${held.length ? `, ${held.length} need fixing` : ""}`, html);
  return { drafts: (drafts ?? []).length, ready: ready.length, held: held.length, failed: fails.length, notified };
}

async function refresh(inv: any) {
  if (!inv.crm_invoice_id || inv.status === "void") return { skipped: true };
  const r = await crm("GET", `/invoices/${inv.crm_invoice_id}?altId=${LOC}&altType=location`);
  const { error } = await db.rpc("apply_invoice_status", { p_id: inv.id, p_status: r.status, p_paid: Number(r.amountPaid ?? 0), p_number: r.invoiceNumber ? String(r.invoiceNumber) : null });
  if (error) throw error;
  return { status: r.status, paid: r.amountPaid };
}

// The CRM copy goes first, so a failure shows on screen and nothing changes here. The CRM passes the void on to Xero.
// It won't void a draft, so a draft (never sent, not in Xero) is deleted there instead.
async function voidInCrm(id: string) {
  const q = `?altId=${LOC}&altType=location`;
  try {
    const r = await crm("GET", `/invoices/${id}${q}`);
    if (r.status === "void") return;
    if (Number(r.amountPaid ?? 0) > 0) throw new Error("it has a payment recorded in the CRM");
    if (r.status === "draft") await crm("DELETE", `/invoices/${id}${q}`);
    else await crm("POST", `/invoices/${id}/void`, { altId: LOC, altType: "location" });
  } catch (e) {
    const m = (e as Error).message;
    if (m.startsWith("CRM 404")) return; // the CRM answers "not found" once an invoice is void or deleted
    throw new Error(`Not voided: the CRM copy couldn't be voided, so nothing was changed. Try again in a minute. (${m})`);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let b: any = {};
  try { b = await req.json(); } catch (_) { /* empty */ }
  try {
    // The database's own jobs (private.call_fn sends x-job-key) can run these without a user; refresh is open because it only
    // reads the CRM and returns counts. Everything else, and anyone without the key, needs finance/admin.
    const jobKey = req.headers.get("x-job-key");
    const isJob = !!jobKey && (await db.rpc("job_key_ok", { p_key: jobKey })).data === true;
    if (b.action !== "refresh" && !(isJob && ["monthly_run", "health_alert", "atw_run", "atw_relayout"].includes(b.action))) {
      const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
      const { data: u } = await db.auth.getUser(jwt);
      if (!u?.user) return json({ error: "Please sign in again." }, 401);
      const { data: me } = await db.from("people").select("roles").eq("auth_user_id", u.user.id).maybeSingle();
      if (!(me?.roles ?? []).some((r: string) => ["finance", "admin"].includes(r))) return json({ error: "Finance only" }, 403);
      // the session itself must count as finance: covers the staff authenticator-app step (my_access reads the caller's own sign-in level)
      const asUser = createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization")! } } });
      const { data: acc } = await asUser.rpc("my_access");
      if (!acc?.finance) return json({ error: "Finish the authenticator-app step, then try again." }, 403);
    }
    const one = async () => {
      const { data } = await db.from("invoices").select("*").eq("id", String(b.invoice_id)).maybeSingle();
      if (!data) throw new Error("Invoice not found");
      return data;
    };
    if (b.action === "push") {
      const inv = await one();
      try { return json(await push(inv)); }
      catch (e) { await db.from("invoices").update({ crm_error: String((e as Error).message).slice(0, 500) }).eq("id", inv.id); throw e; }
    }
    if (b.action === "update") {
      const inv = await one();
      if (inv.status !== "draft") throw new Error("Only a draft can be changed");
      try { return json(inv.crm_invoice_id ? await updateDraft(inv) : await push(inv)); }
      catch (e) { await db.from("invoices").update({ crm_error: String((e as Error).message).slice(0, 500) }).eq("id", inv.id); throw e; }
    }
    if (b.action === "send") {
      const inv = await one(); const cfg = await finance();
      if (inv.payer_kind === "atw") {
        const { data: iss, error } = await db.rpc("atw_check_invoice", { p_id: inv.id });
        if (error) throw error;
        if ((iss ?? []).length && !inv.check_override) return json({ error: "This Access to Work invoice needs fixing first: " + (iss as string[]).join("; "), issues: iss }, 409);
      }
      if (!inv.crm_invoice_id) await push(inv);
      else if (inv.crm_stale) await updateDraft(inv); // never send a copy that's missing the latest changes
      const fresh = await one();
      if (fresh.crm_stale) throw new Error("This invoice was changed while it was being sent. Check it and press Send again.");
      if (!cfg.crm_user_id) return json({ error: "Sending from here needs a CRM user on the ClickBSL sub-account. Until then, open the invoice in the CRM (Payments → Invoices) and press Send." }, 409);
      await crm("POST", `/invoices/${fresh.crm_invoice_id}/send`, { altId: LOC, altType: "location", userId: cfg.crm_user_id, action: "email", liveMode: true });
      await db.from("invoices").update({ sent_from_finance: new Date().toISOString() }).eq("id", fresh.id);
      await refresh(fresh);
      let manager: unknown = null;
      try { manager = await managerHeadsUp(fresh); } catch (e) { manager = { error: (e as Error).message }; console.error("manager heads-up", (e as Error).message); }
      return json({ sent: true, manager });
    }
    if (b.action === "mark_paid") {
      const inv = await one();
      if (!inv.crm_invoice_id) throw new Error("Put the invoice in the CRM first");
      const mode = ["bank_transfer", "cash", "cheque", "card", "other"].includes(b.mode) ? b.mode : "bank_transfer";
      const amount = Number(inv.total) - Number(inv.amount_paid || 0);
      await crm("POST", `/invoices/${inv.crm_invoice_id}/record-payment`, { altId: LOC, altType: "location", mode, amount, notes: String(b.note || "Recorded in the ClickBSL finance panel").slice(0, 300), card: { brand: "", last4: "" }, cheque: { number: "" } });
      return json(await refresh(inv));
    }
    if (b.action === "void") {
      const inv = await one();
      if (["paid", "part_paid"].includes(inv.status)) throw new Error("It has payments against it: use a credit note in the CRM instead");
      if (inv.crm_invoice_id && inv.status !== "void") await voidInCrm(inv.crm_invoice_id);
      const userDb = createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization")! } } });
      const { error } = await userDb.rpc("void_invoice", { p_id: inv.id });
      if (error) throw new Error(`${inv.crm_invoice_id ? "It was voided in the CRM but not here. Press Void again. " : ""}(${error.message})`);
      return json({ void: true });
    }
    if (b.action === "manager_headsup") {
      const inv = await one();
      if (inv.payer_kind !== "atw" || !["sent", "part_paid", "paid"].includes(inv.status)) throw new Error("Only for Access to Work invoices that have been sent");
      if (inv.manager_notified_at) throw new Error("The manager has already been emailed about this invoice");
      const r: any = await managerHeadsUp(inv);
      if (r.skipped) throw new Error(r.skipped === "no manager email" ? "Add the manager's email in the Awards table first" : "Couldn't email the manager");
      return json(r);
    }
    if (b.action === "atw_renumber") {
      // put George's number on every Access to Work draft already in the CRM
      const { data } = await db.from("invoices").select("*").eq("status", "draft").eq("payer_kind", "atw").not("crm_invoice_id", "is", null);
      const out: any[] = [];
      for (const inv of data ?? []) {
        try { out.push({ payer: inv.payer_name, ...(await atwRenumber(inv)) }); }
        catch (e) { out.push({ payer: inv.payer_name, error: (e as Error).message }); }
      }
      return json({ renumbered: out });
    }
    if (b.action === "atw_relayout") {
      // re-save Access to Work drafts already in the CRM from their lines (rate x hours); the number stays, the period and total follow the lines
      const { data } = await db.from("invoices").select("*").eq("status", "draft").eq("payer_kind", "atw").not("crm_invoice_id", "is", null);
      const out: any[] = [];
      for (const inv of data ?? []) {
        try {
          const r = await crm("GET", `/invoices/${inv.crm_invoice_id}?altId=${LOC}&altType=location`);
          if (r.status !== "draft") { out.push({ payer: inv.payer_name, skipped: "not a draft in the CRM" }); continue; }
          const cfg = await finance(); const vat = Number(cfg.vat_rate || 0);
          const taxes = vat > 0 ? [{ _id: "uk-vat-" + vat, name: "VAT", rate: vat, calculation: "exclusive", description: `VAT ${vat}%` }] : undefined;
          const items = (inv.lines || []).flatMap((l: any) => lineItems(l, true)).map((it: any) => ({ name: it.name, description: it.description, amount: it.amount, qty: it.qty ?? 1, currency: "GBP", type: "one_time", ...(taxes ? { taxes } : {}) }));
          const sum = Math.round(items.reduce((s: number, it: any) => s + it.amount * it.qty, 0) * 100) / 100;
          // the lines must come to the invoice's own total (sessions can be added to a draft, so the CRM total may be out of date)
          if (Math.abs(sum - Number(inv.subtotal)) > 0.005) { out.push({ payer: inv.payer_name, skipped: `lines come to ${sum}, invoice subtotal ${inv.subtotal}` }); continue; }
          const cd = r.contactDetails || {};
          const period = `${dt(inv.period_start)} – ${dt(inv.period_end)}`;
          const u = await crm("PUT", `/invoices/${inv.crm_invoice_id}`, {
            altId: LOC, altType: "location", name: `ClickBSL – ${inv.payer_name} – ${dt(inv.period_start)} to ${dt(inv.period_end)}`, title: r.title || "INVOICE", currency: r.currency || "GBP",
            invoiceNumber: r.invoiceNumber, invoiceNumberPrefix: r.invoiceNumberPrefix || "INV-",
            businessDetails: r.businessDetails, termsNotes: String(r.termsNotes || "").replace(/Sessions [^<]*? – [^<]*?\./, `Sessions ${period}.`), discount: r.discount || { type: "percentage", value: 0 },
            contactDetails: { id: cd.id, name: cd.name, email: cd.email, ...(toE164(cd.phoneNo) ? { phoneNo: toE164(cd.phoneNo) } : {}), ...(cd.companyName ? { companyName: cd.companyName } : {}), ...(cd.address?.addressLine1 ? { address: cd.address } : {}) },
            invoiceItems: items, issueDate: String(r.issueDate).slice(0, 10), dueDate: String(r.dueDate).slice(0, 10), liveMode: r.liveMode ?? true,
          });
          if (Math.abs(Number(u.total) - Number(inv.total)) > 0.005) throw new Error(`CRM total ${u.total} doesn't match the invoice (${inv.total})`);
          await db.from("invoices").update({ synced_at: new Date().toISOString() }).eq("id", inv.id);
          out.push({ payer: inv.payer_name, number: u.invoiceNumber, total: u.total, was: r.total, per_hour: items.filter((i: any) => i.qty !== 1).length, lines: items.length });
        } catch (e) { out.push({ payer: inv.payer_name, error: (e as Error).message }); }
      }
      return json({ relayout: out });
    }
    if (b.action === "sync_products") return json({ products: await syncProducts() });
    if (b.action === "monthly_run") return json(await monthlyRun());
    if (b.action === "health_alert") return json(await healthAlert());
    if (b.action === "atw_run") return json(await atwRun());
    if (b.action === "refresh") {
      let q = db.from("invoices").select("*").not("crm_invoice_id", "is", null).in("status", ["draft", "sent", "part_paid"]);
      if (b.invoice_id) q = q.eq("id", String(b.invoice_id));
      const { data } = await q;
      let changed = 0, errors = 0; const viaCrm: any[] = [];
      for (const inv of data ?? []) {
        try {
          const r: any = await refresh(inv); if (r.status && r.status !== inv.status) changed++;
          // safety net: an AtW invoice sent with the CRM's own Send button skipped the check and the manager heads-up
          if (inv.payer_kind === "atw" && inv.status === "draft" && r.status && !["draft", "void"].includes(r.status) && !inv.sent_from_finance && !inv.crm_send_alert_at) {
            viaCrm.push(inv);
            await db.from("invoices").update({ crm_send_alert_at: new Date().toISOString() }).eq("id", inv.id);
          }
        } catch (e) { errors++; console.error(inv.id, (e as Error).message); }
      }
      if (viaCrm.length) {
        const li = viaCrm.map((i) => `<li><b>${esc(i.payer_name)}</b> (£${Number(i.total).toFixed(2)})${(i.check_issues || []).length && !i.check_override ? ` — it had problems: ${(i.check_issues as string[]).map(esc).join("; ")}` : ""}</li>`).join("");
        await emailStaff(`ClickBSL: ${viaCrm.length} Access to Work invoice${viaCrm.length === 1 ? " was" : "s were"} sent from the CRM`,
          `<p>Hi,</p><p>These Access to Work invoices were sent with the Send button in the CRM, not from <b>Finance → Access to Work</b>, so they skipped the check and the manager wasn't emailed:</p><ul>${li}</ul>
          <p>Check them. If they're right, open Finance → Access to Work and press <b>Email manager</b> on each one under Recently sent. Next time, send Access to Work invoices from Finance.</p><p>— ClickBSL</p>`).catch((e) => console.error("crm-send alert", e.message));
      }
      return json({ checked: (data ?? []).length, changed, errors, sent_from_crm: viaCrm.length });
    }
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
