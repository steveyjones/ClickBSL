// Finance <-> CRM invoices. Finance/admin only, except "refresh" (status read-back, also run hourly by cron).
//   { action: "push",      invoice_id }  create the draft invoice in the CRM (Xero picks it up from there)
//   { action: "send",      invoice_id }  email it from the CRM (needs app_settings.finance.crm_user_id)
//   { action: "mark_paid", invoice_id, mode?, note? }  record a manual payment on the CRM invoice (syncs to Xero)
//   { action: "void",      invoice_id }  void locally (charges go back to "ready to invoice") and in the CRM
//   { action: "refresh",   invoice_id? } read status / amount paid back from the CRM
//   { action: "monthly_run" }            (cron, 1st of the month) put new drafts in the CRM and email finance a summary; at most once every 6 hours
//   { action: "health_alert" }           (nightly health check) email the latest problems to finance, once per check; reads them from the database, never from the request
//   { action: "sync_products" }          make each CRM product's price match the Finance → Prices tab (creates the price if missing)
//   { action: "atw_run" }                (cron, alternate Mondays) put new Access to Work drafts in the CRM and email finance which are ready and which are held; at most once every 6 hours
// Access to Work invoices: "send" re-runs the check (atw_check_invoice) and refuses while it finds problems, unless finance overrode it with a reason.
// After a successful send, the award's manager gets a one-off heads-up that Access to Work will email them to confirm the claim.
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

async function finance() { const { data } = await db.from("app_settings").select("value").eq("key", "finance").maybeSingle(); return data?.value ?? {}; }

async function contactFor(inv: any): Promise<{ id: string; name: string; email: string; phone: string; company?: string }> {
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
  return { id, name: name || inv.payer_name || email, email, phone: p?.phone || "", company: inv.payer_kind === "organisation" || inv.payer_kind === "contract" ? inv.payer_name : undefined };
}

async function push(inv: any) {
  if (inv.crm_invoice_id) return { already: true };
  if (inv.status === "void") throw new Error("This invoice is void");
  const cfg = await finance();
  const settings = await crm("GET", `/invoices/settings?altId=${LOC}&altType=location`);
  const c = await contactFor(inv);
  const vat = Number(cfg.vat_rate || 0);
  const taxes = vat > 0 ? [{ _id: "uk-vat-" + vat, name: "VAT", rate: vat, calculation: "exclusive", description: `VAT ${vat}%` }] : undefined;
  const items = (inv.lines || []).map((l: any) => ({
    name: `${SVC[l.service] || "BSL interpreting"} · ${dt(l.date)}`,
    description: [l.reference, l.start_time, hm(l.minutes) && `${hm(l.minutes)} billed`, l.deaf_person && `for ${l.deaf_person}`, l.description && !/^Charge: \d+ min$/.test(l.description) ? l.description.replace(/^Charge: \d+ min,?\s*/, "incl. ") : ""].filter(Boolean).join(" · "),
    amount: Number(l.amount), qty: 1, currency: "GBP", type: "one_time", ...(taxes ? { taxes } : {}),
  }));
  const notes = [cfg.invoice_note, inv.po_number && `PO number: ${inv.po_number}`, inv.atw_reference && `Access to Work reference: ${inv.atw_reference}`, `Sessions ${dt(inv.period_start)} – ${dt(inv.period_end)}.`].filter(Boolean).join("<br>");
  const body = {
    altId: LOC, altType: "location", name: `ClickBSL – ${inv.payer_name} – ${month(inv.period_end)}`, title: "INVOICE",
    businessDetails: settings.businessDetails, currency: "GBP", items, discount: { type: "percentage", value: 0 },
    termsNotes: `<p>${notes}</p>`,
    contactDetails: { id: c.id, name: c.name, email: c.email, phoneNo: c.phone, ...(c.company ? { companyName: c.company } : {}) },
    issueDate: inv.issue_date, dueDate: inv.due_date, sentTo: { email: [c.email] }, liveMode: true,
  };
  const r = await crm("POST", "/invoices/", body);
  await db.from("invoices").update({ crm_invoice_id: r._id, invoice_number: r.invoiceNumber ? String(r.invoiceNumber) : null, crm_error: null, synced_at: new Date().toISOString() }).eq("id", inv.id);
  return { crm_invoice_id: r._id, invoice_number: r.invoiceNumber, total: r.total };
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
    }
  }
  if (!(drafts ?? []).length) return { drafts: 0 };
  const html = `<p>Hi,</p><p>This fortnight's Access to Work invoices are in <b>Finance → Access to Work</b>.</p>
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let b: any = {};
  try { b = await req.json(); } catch (_) { /* empty */ }
  try {
    // refresh (reads the CRM) and monthly_run (cron; rate-limited, only acts on existing drafts) don't need a user; everything else needs finance/admin
    if (!["refresh", "monthly_run", "health_alert", "atw_run"].includes(b.action)) {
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
    if (b.action === "send") {
      const inv = await one(); const cfg = await finance();
      if (inv.payer_kind === "atw") {
        const { data: iss, error } = await db.rpc("atw_check_invoice", { p_id: inv.id });
        if (error) throw error;
        if ((iss ?? []).length && !inv.check_override) return json({ error: "This Access to Work invoice needs fixing first: " + (iss as string[]).join("; "), issues: iss }, 409);
      }
      if (!inv.crm_invoice_id) await push(inv);
      const fresh = await one();
      if (!cfg.crm_user_id) return json({ error: "Sending from here needs a CRM user on the ClickBSL sub-account. Until then, open the invoice in the CRM (Payments → Invoices) and press Send." }, 409);
      await crm("POST", `/invoices/${fresh.crm_invoice_id}/send`, { altId: LOC, altType: "location", userId: cfg.crm_user_id, action: "email", liveMode: true });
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
      const userDb = createClient(URL_, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization")! } } });
      const { error } = await userDb.rpc("void_invoice", { p_id: inv.id });
      if (error) throw error;
      if (inv.crm_invoice_id) await crm("POST", `/invoices/${inv.crm_invoice_id}/void`, { altId: LOC, altType: "location" }).catch((e) => console.error("crm void", e.message));
      return json({ void: true });
    }
    if (b.action === "sync_products") return json({ products: await syncProducts() });
    if (b.action === "monthly_run") return json(await monthlyRun());
    if (b.action === "health_alert") return json(await healthAlert());
    if (b.action === "atw_run") return json(await atwRun());
    if (b.action === "refresh") {
      let q = db.from("invoices").select("*").not("crm_invoice_id", "is", null).in("status", ["draft", "sent", "part_paid"]);
      if (b.invoice_id) q = q.eq("id", String(b.invoice_id));
      const { data } = await q;
      let changed = 0, errors = 0;
      for (const inv of data ?? []) {
        try { const r: any = await refresh(inv); if (r.status && r.status !== inv.status) changed++; } catch (e) { errors++; console.error(inv.id, (e as Error).message); }
      }
      return json({ checked: (data ?? []).length, changed, errors });
    }
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
