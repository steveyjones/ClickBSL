// One-off (Dec 2026): preview copies of the Access to Work invoices already sent, in Sally's layout, for Sally and Sabrina to check
// before the live invoices are re-saved. Creates DRAFT invoices on the Test Client CRM contact only; never touches the real invoices.
//   { action: "create", offset?, limit? }  make a preview draft for each sent AtW invoice (skips ones already previewed)
//   { action: "list" }                       the previews made so far
//   { action: "update", id, items: [{ name, amount, qty }] }  re-save one PREVIEW draft with edited lines (from the review sheet)
//   { action: "delete" }                     delete every preview draft this function made
// Review panel (Sally, 17 Dec 2026): GET returns the page HTML, which a CRM page loads; the panel opens with a private link carrying the review key.
//   { action: "review_list" }                every preview with its lines, the live invoice and whether it's approved
//   { action: "approve", id }                re-save the LIVE invoice with the preview's lines and notes (same number, contact, dates); a total change adds a ledger adjustment and updates invoices.total
// 22 Dec 2026 (Sally, Steve): Access to Work only wants the AtW number and the client's home address, so approving never prints the client's email or phone.
// The CRM won't save an invoice with no contact detail at all, so ClickBSL's finance email goes in its place. The home address comes from the CRM contact.
// The panel's HTML is kept in the database (private.atw_panel), not here, because it names clients and this repository is public.
// Keys: header x-preview-key. KEY_HASH (admin) can do everything; REVIEW_HASH can do review_list, update and approve. Keys are kept outside the repo.
import { createClient } from "npm:@supabase/supabase-js@2";

const KEY_HASH = "6b0e88d3ebef62f1b8128b497e18ce779e07e9e14dc849f7a298c27067bc659e";
const REVIEW_HASH = "7d9adfb891f4a9272be651d4b1a952abf1dea963bccbfe87498194c200eacebe";
const LOC = "igY5C7yCUh8I0RGTFMWz";
const API = "https://services.leadconnectorhq.com";
const TEST_CONTACT = { id: "VCpZfC9buX6B52ZVrHdN", email: "trainingguyfx@gmail.com" };
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, x-preview-key", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const CANCEL = "Please note that the following cancellation policy applies to all confirmed bookings: 0-7 days notice = 100% fee, 8-14 days notice = 50% fee, 15 days and over = no fee. With confirmation of our booking you have acknowledged and accept this cancellation policy.";

async function crm(method: string, path: string, body?: unknown) {
  const res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`CRM ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
const ddmmyy = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(2, 4)}`;

// Sally's layout (17 Dec 2026): one line per booking, "BSL Support Worker: Name - dd/mm/yy", hours x hourly rate. No times, service type or references.
export function sallyLines(lines: any[]) {
  return lines.map((l) => {
    const amount = Number(l.amount), mins = Number(l.minutes || 0), who = l.worker ? `: ${l.worker}` : "";
    if (l.adjustment) return { name: `Adjustment - ${ddmmyy(l.date)}`, amount, qty: 1 };
    if (l.late_cancel) return { name: `Cancellation charge${who} - ${ddmmyy(l.date)}`, amount, qty: 1 };
    const m = String(l.description || "").match(/at £([\d.]+)\/hr(?:\s*x\s*(\d+)\s*interpreters?)?/i);
    const n = m && m[2] ? Number(m[2]) : 1;
    const title = `BSL Support Worker${n > 1 ? `s x${n}` : ""}${who} - ${ddmmyy(l.date)}`;
    const rate = m ? Number(m[1]) : (mins ? Math.round(amount / (mins / 60) * 100) / 100 : 0);
    const qty = Math.round(mins / 60 * n * 100) / 100;
    if (rate > 0 && qty > 0 && Math.abs(Math.round(rate * qty * 100) / 100 - amount) < 0.005) return { name: title, amount: rate, qty };
    return { name: title, amount, qty: 1 };
  });
}
// Old terms notes with the cancellation policy added before the company footer
function terms(old: string) {
  const s = String(old || "");
  const i = s.lastIndexOf("<br><br>");
  return i > 0 ? s.slice(0, i) + `<br><br>${CANCEL}` + s.slice(i) : s.replace(/<\/p>$/, `<br><br>${CANCEL}</p>`);
}

const FINANCE_EMAIL = "team@finance.clickbsl.com";
async function billedTo(cd: any) {
  const k = (await crm("GET", `/contacts/${cd.id}`)).contact ?? {};
  const address = k.address1 ? { addressLine1: k.address1, city: k.city || "", postalCode: k.postalCode || "", countryCode: k.country || "GB" } : cd.address;
  return { id: cd.id, name: cd.name, email: FINANCE_EMAIL, ...(cd.companyName ? { companyName: cd.companyName } : {}), ...(address ? { address } : {}) };
}
const withRef = (t: string, ref?: string | null) => !ref || /Access to Work reference:/.test(t) ? t : t.replace(/Sessions /, `Access to Work reference: ${ref}<br>Sessions `);

async function previews() {
  const out: any[] = []; let offset = 0;
  for (;;) {
    const r = await crm("GET", `/invoices/?altId=${LOC}&altType=location&contactId=${TEST_CONTACT.id}&limit=100&offset=${offset}`);
    const list = r.invoices ?? r.data ?? [];
    out.push(...list.filter((x: any) => String(x.invoiceNumber || "").startsWith("PREVIEW-")));
    if (list.length < 100) break; offset += 100;
  }
  return out;
}

async function reviewList() {
  const ps = await previews();
  const { data } = await db.from("invoices").select("id, invoice_number, payer_name, crm_invoice_id, total, status").eq("payer_kind", "atw");
  const byNum = new Map((data ?? []).map((i: any) => [i.invoice_number, i]));
  const out: any[] = [];
  for (let k = 0; k < ps.length; k += 6) {
    const full = await Promise.all(ps.slice(k, k + 6).map((p: any) => crm("GET", `/invoices/${p._id}?altId=${LOC}&altType=location`)));
    for (const f of full) {
      const num = String(f.invoiceNumber).replace(/^PREVIEW-/, ""), inv: any = byNum.get(num);
      if (!inv) continue;
      const ap = String(f.name || "").match(/^APPROVED (.+?) – /);
      out.push({ number: num, payer: inv.payer_name, live: inv.crm_invoice_id, preview: f._id, total_live: Number(inv.total), total_preview: f.total,
        approved: ap ? ap[1] : null, items: (f.invoiceItems || []).map((it: any) => ({ name: it.name, qty: it.qty, amount: it.amount })) });
    }
  }
  return out.sort((a, b) => a.payer.localeCompare(b.payer) || a.number.localeCompare(b.number));
}

async function approve(id: string, by: string) {
  if (!["Sally", "Sabrina", "George", "Helen", "Steve"].includes(by)) throw new Error("Choose your name at the top first");
  const p = await crm("GET", `/invoices/${id}?altId=${LOC}&altType=location`);
  if (!String(p.invoiceNumber || "").startsWith("PREVIEW-") || p.status !== "draft") throw new Error("That isn't a preview invoice");
  const num = String(p.invoiceNumber).replace(/^PREVIEW-/, "");
  const { data: inv } = await db.from("invoices").select("*").eq("payer_kind", "atw").eq("invoice_number", num).maybeSingle();
  if (!inv?.crm_invoice_id) throw new Error("Couldn't find the live invoice " + num);
  const o = await crm("GET", `/invoices/${inv.crm_invoice_id}?altId=${LOC}&altType=location`);
  if (o.status !== "sent") throw new Error(`The live invoice is ${o.status}, so it can't be changed here. Ask Steve.`);
  if (Number(o.amountPaid || 0) > 0 || Number(inv.amount_paid || 0) > 0) throw new Error("Part of this invoice has been paid, so it can't be changed here. Ask Steve.");
  const oldTotal = Math.round(Number(o.total) * 100) / 100, newTotal = Math.round(Number(p.total) * 100) / 100;
  if (!(newTotal > 0)) throw new Error("The new total must be above zero");
  const award = inv.funding_id ? (await db.from("funding_accounts").select("reference, atw_reference").eq("id", inv.funding_id).maybeSingle()).data : null;
  const u = await crm("PUT", `/invoices/${inv.crm_invoice_id}`, {
    altId: LOC, altType: "location", name: o.name, title: o.title || "INVOICE", currency: o.currency || "GBP",
    invoiceNumber: o.invoiceNumber, invoiceNumberPrefix: o.invoiceNumberPrefix || "INV-",
    businessDetails: o.businessDetails, termsNotes: withRef(String(p.termsNotes || ""), award?.atw_reference), discount: o.discount || { type: "percentage", value: 0 },
    contactDetails: await billedTo(o.contactDetails || {}),
    invoiceItems: (p.invoiceItems || []).map((it: any) => ({ name: it.name, description: it.description || "", currency: "GBP", amount: it.amount, qty: it.qty, type: "one_time" })),
    issueDate: String(o.issueDate).slice(0, 10), dueDate: String(o.dueDate).slice(0, 10), liveMode: o.liveMode ?? true,
  });
  if (Math.abs(Number(u.total) - newTotal) > 0.005 || u.status !== "sent") throw new Error(`Check this one: the CRM now shows ${u.status} £${u.total} (expected £${newTotal.toFixed(2)})`);
  const when = new Date().toLocaleString("en-GB", { timeZone: "Europe/London", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) + " by " + by;
  const pc = p.contactDetails || {};
  await crm("PUT", `/invoices/${id}`, {
    altId: LOC, altType: "location", name: `APPROVED ${when} – ${String(p.name).replace(/^APPROVED .+? – /, "")}`, title: p.title || "INVOICE", currency: "GBP",
    invoiceNumber: p.invoiceNumber, invoiceNumberPrefix: "", businessDetails: p.businessDetails, termsNotes: p.termsNotes, discount: p.discount,
    contactDetails: { id: pc.id, name: pc.name, email: pc.email },
    invoiceItems: (p.invoiceItems || []).map((it: any) => ({ name: it.name, description: "", currency: "GBP", amount: it.amount, qty: it.qty, type: "one_time" })),
    issueDate: String(p.issueDate).slice(0, 10), dueDate: String(p.dueDate).slice(0, 10), liveMode: true,
  });
  const diff = Math.round((newTotal - oldTotal) * 100) / 100;
  if (Math.abs(diff) > 0.005) {
    // ledger rows can't be edited: record the change as one adjustment on the invoice, which also moves the award's amount used
    const fref = award?.reference ?? null;
    const { error: le } = await db.from("ledger_entries").insert({
      reference: `ADJ-INV-${num}-${Date.now()}`, entry_type: "adjustment", direction: diff > 0 ? "debit" : "credit", amount: Math.abs(diff), minutes: 0,
      entry_date: new Date().toISOString().slice(0, 10), status: "invoiced", funding_id: inv.funding_id, funding_reference: fref, invoice_id: inv.id,
      description: `Invoice ${num} changed in Sally's review by ${by}: £${oldTotal.toFixed(2)} to £${newTotal.toFixed(2)}`,
    });
    if (le) throw new Error("The live invoice was updated but the ledger wasn't: tell Steve (" + le.message + ")");
  }
  const { error: ue } = await db.from("invoices").update({ subtotal: newTotal, total: newTotal, synced_at: new Date().toISOString() }).eq("id", inv.id);
  if (ue) throw new Error("The live invoice was updated but our record wasn't: tell Steve (" + ue.message + ")");
  console.log("approved", num, inv.crm_invoice_id, when, oldTotal, newTotal);
  return { number: num, approved: when, total: u.total, was: oldTotal, xero: (u.syncDetails || []).map((x: any) => x.type + ":" + (x.status || "")).join(",") };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method === "GET") return new Response((await db.rpc("atw_panel_html")).data ?? "The review page couldn't load. Please refresh.", { headers: { ...cors, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  const given = new TextEncoder().encode(req.headers.get("x-preview-key") ?? "");
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", given))).map((x) => x.toString(16).padStart(2, "0")).join("");
  const admin = hash === KEY_HASH;
  if (!admin && hash !== REVIEW_HASH) return json({ error: "This link isn't valid. Please use the full link you were sent." }, 403);
  const b = await req.json().catch(() => ({}));
  if (!admin && !["review_list", "update", "approve"].includes(b.action)) return json({ error: "Not allowed" }, 403);
  try {
    if (b.action === "review_list") return json({ invoices: await reviewList() });
    if (b.action === "approve") return json(await approve(String(b.id), String(b.by || "")));
    if (b.action === "list") return json((await previews()).map((p: any) => ({ id: p._id, number: p.invoiceNumber, total: p.total, status: p.status })));
    if (b.action === "delete") {
      const out: any[] = [];
      for (const p of await previews()) {
        if (p.status !== "draft") { out.push({ number: p.invoiceNumber, skipped: p.status }); continue; }
        try { await crm("DELETE", `/invoices/${p._id}?altId=${LOC}&altType=location`); out.push({ number: p.invoiceNumber, deleted: true }); }
        catch (e) { out.push({ number: p.invoiceNumber, error: (e as Error).message }); }
      }
      return json(out);
    }
    if (b.action === "update") {
      const o = await crm("GET", `/invoices/${b.id}?altId=${LOC}&altType=location`);
      if (!String(o.invoiceNumber || "").startsWith("PREVIEW-") || o.status !== "draft") return json({ error: "Only PREVIEW drafts can be changed here" }, 400);
      const items = (b.items || []).map((it: any) => ({ name: String(it.name), description: "", amount: Number(it.amount), qty: Number(it.qty), currency: "GBP", type: "one_time" }));
      if (!items.length || items.some((it: any) => !it.name || !Number.isFinite(it.amount) || !Number.isFinite(it.qty))) return json({ error: "Bad lines" }, 400);
      const cd = o.contactDetails || {};
      const u = await crm("PUT", `/invoices/${b.id}`, {
        altId: LOC, altType: "location", name: String(o.name).replace(/^APPROVED .+? – /, ""), title: o.title || "INVOICE", currency: "GBP", invoiceNumber: o.invoiceNumber, invoiceNumberPrefix: "",
        businessDetails: o.businessDetails, termsNotes: o.termsNotes, discount: o.discount || { type: "percentage", value: 0 },
        contactDetails: { id: cd.id, name: cd.name, email: cd.email }, invoiceItems: items,
        issueDate: String(o.issueDate).slice(0, 10), dueDate: String(o.dueDate).slice(0, 10), liveMode: true,
      });
      return json({ id: b.id, number: u.invoiceNumber, total: u.total, was: o.total });
    }
    if (b.action !== "create") return json({ error: "Unknown action" }, 400);
    const done = new Set((await previews()).map((p: any) => String(p.invoiceNumber).replace(/^PREVIEW-/, "")));
    const { data } = await db.from("invoices").select("*").eq("payer_kind", "atw").eq("status", "sent").not("crm_invoice_id", "is", null).order("invoice_number");
    const todo = (data ?? []).filter((i: any) => !/^test/i.test(i.payer_name)).slice(Number(b.offset || 0), Number(b.offset || 0) + Number(b.limit || 10));
    const out: any[] = [];
    for (const inv of todo) {
      if (done.has(inv.invoice_number)) { out.push({ number: inv.invoice_number, skipped: "already previewed" }); continue; }
      try {
        const o = await crm("GET", `/invoices/${inv.crm_invoice_id}?altId=${LOC}&altType=location`);
        const items = sallyLines(inv.lines || []).map((it) => ({ ...it, description: "", currency: "GBP", type: "one_time" }));
        const sum = Math.round(items.reduce((s, it) => s + it.amount * it.qty, 0) * 100) / 100;
        const r = await crm("POST", "/invoices/", {
          altId: LOC, altType: "location", name: `PREVIEW for checking – ${inv.payer_name} – not sent`, title: "INVOICE",
          businessDetails: o.businessDetails, currency: "GBP", items, discount: { type: "percentage", value: 0 }, termsNotes: terms(o.termsNotes),
          contactDetails: { id: TEST_CONTACT.id, name: o.contactDetails?.name || inv.payer_name, email: TEST_CONTACT.email, phoneNo: "" },
          invoiceNumber: `PREVIEW-${inv.invoice_number}`, invoiceNumberPrefix: "",
          issueDate: String(o.issueDate).slice(0, 10), dueDate: String(o.dueDate).slice(0, 10), sentTo: { email: [TEST_CONTACT.email] }, liveMode: true,
        });
        out.push({ number: inv.invoice_number, payer: inv.payer_name, live: inv.crm_invoice_id, preview: r._id, total_now: o.total, total_preview: r.total, lines_sum: sum });
      } catch (e) { out.push({ number: inv.invoice_number, payer: inv.payer_name, error: (e as Error).message }); }
    }
    return json(out);
  } catch (e) { return json({ error: (e as Error).message }, 500); }
});
