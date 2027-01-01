// ghl-sync: Supabase -> GHL. Called by database triggers with { table, id }; the row is re-read with the service role.
// Organisations become GHL Companies (Businesses); their people are linked to the Company, and their bookings and funding are associated with it.
import { createClient } from "npm:@supabase/supabase-js@2.46.1";

var GHL_LOCATION_ID = "igY5C7yCUh8I0RGTFMWz";
var OBJECT_KEYS = { booking: "custom_objects.bookings", funding: "custom_objects.funding_accounts", ledger: "custom_objects.ledger_entries" };
var ASSOCIATIONS = {
  bookingClient: { id: "6b0e0910505437a4a5efe3fa" },
  bookingInterpreter: { id: "6b0e09119461559ab7b72283" },
  bookingCoworker: { id: "6b0e0911bda916aca0c26f9d" },
  bookingBooker: { id: "6b0e09126154b92b473caf5f" },
  fundingHolder: { id: "6b0e0913a40c0bce8a6672e4" },
  bookingFunding: { id: "6b0e091386804e4dd1f5dda9" },
  ledgerBooking: { id: "6b0e091477e29fee7bbd60db" },
  ledgerFunding: { id: "6b0e09159461559ab7b7251a" },
  // first record = Company (business), second = the custom object record
  organisationBooking: { id: "6b0feb6c146ac44806288173" },
  organisationFunding: { id: "6b0feb70f7526e5f6ddbbcc5" }
};
var BOOKING_STATUS = ["requested", "offered", "confirmed", "in_progress", "completed", "timesheet_in", "invoiced", "paid", "cancelled", "unfilled"];
var SERVICE = ["onsite", "remote", "on_demand"];
var APPOINTMENT_TYPE = ["medical", "work", "education", "legal", "social_care", "other"];
var REPEATS = ["once", "weekly", "fortnightly", "monthly"];
var PLATFORM = ["clickbsl_video", "zoom", "teams", "google_meet", "phone"];
var INTERPRETER_PREF = ["any", "specific", "female", "male"];
var BOOKING_FUNDING = ["atw", "employer", "public_body", "minutes", "subscription", "self_pay"];
var CONTACT_PREF = ["email", "sms", "whatsapp_video"];
var BOOKING_SOURCE = ["web_form", "app", "ops", "psim_import"];
var FUNDING_TYPE = ["atw", "employer_contract", "public_contract", "subscription", "prepaid_credit", "payg"];
var FUNDING_STATUS = ["pending", "active", "low", "exhausted", "expired"];
var LEDGER_TYPE = ["charge", "minutes_used", "credit_purchase", "subscription_allowance", "payment", "refund", "adjustment", "interpreter_payout"];
var LEDGER_DIRECTION = ["debit", "credit"];
var LEDGER_STATUS = ["pending", "posted", "invoiced", "paid", "void"];
var SUPPORT_TYPE = ["interpreter", "csw"];
var BOOKING_FIELDS = [
  { db: "reference", ghl: "booking_reference", kind: "text" },
  { db: "status", ghl: "status", kind: "option", options: BOOKING_STATUS },
  { db: "service", ghl: "service", kind: "option", options: SERVICE },
  { db: "support_type", ghl: "support_type", kind: "option", options: SUPPORT_TYPE },
  { db: "appointment_type", ghl: "appointment_type", kind: "option", options: APPOINTMENT_TYPE },
  { db: "start_date", ghl: "start_date", kind: "date" },
  { db: "start_time", ghl: "start_time", kind: "text" },
  { db: "duration_minutes", ghl: "duration_minutes", kind: "number" },
  { db: "repeats", ghl: "repeats", kind: "option", options: REPEATS },
  { db: "address", ghl: "address", kind: "text" },
  { db: "town", ghl: "town", kind: "text" },
  { db: "postcode", ghl: "postcode", kind: "text" },
  { db: "ask_for", ghl: "ask_for", kind: "text" },
  { db: "platform", ghl: "platform", kind: "option", options: PLATFORM },
  { db: "meeting_link", ghl: "meeting_link", kind: "text" },
  { db: "interpreter_preference", ghl: "interpreter_preference", kind: "option", options: INTERPRETER_PREF },
  { db: "preferred_interpreter", ghl: "preferred_interpreter", kind: "text" },
  { db: "funding_type", ghl: "funding_type", kind: "option", options: BOOKING_FUNDING },
  { db: "atw_reference", ghl: "atw_reference", kind: "text" },
  { db: "organisation", ghl: "organisation", kind: "text" },
  { db: "po_number", ghl: "po_number", kind: "text" },
  { db: "invoice_email", ghl: "invoice_email", kind: "email" },
  { db: "client_name", ghl: "client_name", kind: "text" },
  { db: "client_email", ghl: "client_email", kind: "email" },
  { db: "client_phone", ghl: "client_phone", kind: "phone" },
  { db: "deaf_person_name", ghl: "deaf_person_name", kind: "text" },
  { db: "contact_preference", ghl: "contact_preference", kind: "option", options: CONTACT_PREF },
  { db: "interpreter_name", ghl: "interpreter_name", kind: "text" },
  { db: "interpreter_email", ghl: "interpreter_email", kind: "email" },
  { db: "coworker_name", ghl: "coworker_name", kind: "text" },
  { db: "interpreters_needed", ghl: "interpreters_needed", kind: "number" },
  { db: "notes", ghl: "notes", kind: "text" },
  { db: "source", ghl: "source", kind: "option", options: BOOKING_SOURCE },
  { db: "charge_total", ghl: "charge_total", kind: "money" },
  { db: "interpreter_fee", ghl: "interpreter_fee", kind: "money" },
  { db: "travel_mileage", ghl: "travel_mileage", kind: "money" },
  { db: "actual_minutes", ghl: "actual_minutes", kind: "number" }
];
var FUNDING_FIELDS = [
  { db: "reference", ghl: "funding_reference", kind: "text" },
  { db: "funding_type", ghl: "funding_type", kind: "option", options: FUNDING_TYPE },
  { db: "status", ghl: "status", kind: "option", options: FUNDING_STATUS },
  { db: "holder_name", ghl: "holder_name", kind: "text" },
  { db: "atw_reference", ghl: "atw_reference", kind: "text" },
  { db: "start_date", ghl: "start_date", kind: "date" },
  { db: "end_date", ghl: "end_date", kind: "date" },
  { db: "award_amount", ghl: "award_amount", kind: "money" },
  { db: "amount_used", ghl: "amount_used", kind: "money" },
  { db: "amount_remaining", ghl: "amount_remaining", kind: "money" },
  { db: "minutes_allowance", ghl: "minutes_allowance", kind: "number" },
  { db: "minutes_used", ghl: "minutes_used", kind: "number" },
  { db: "minutes_remaining", ghl: "minutes_remaining", kind: "number" },
  { db: "services_allowed", ghl: "services_allowed", kind: "options", options: SERVICE },
  { db: "hourly_rate", ghl: "hourly_rate", kind: "money" },
  { db: "out_of_hours_rate", ghl: "out_of_hours_rate", kind: "money" },
  { db: "invoice_email", ghl: "invoice_email", kind: "email" },
  { db: "po_number", ghl: "po_number", kind: "text" },
  { db: "xero_contact_id", ghl: "xero_contact_id", kind: "text" },
  { db: "notes", ghl: "notes", kind: "text" },
  { db: "amount_reserved", ghl: "amount_reserved", kind: "money" },
  { db: "renewal_reminder_days", ghl: "renewal_reminder_days", kind: "number" },
  { db: "manager_email", ghl: "manager_email", kind: "email" },
  // AtW Award folder in the CRM: also edited there and pulled back by crm-funding-pull
  { db: "manager_name", ghl: "manager_name", kind: "text" },
  { db: "opening_used", ghl: "opening_used", kind: "money" },
  { db: "payer_organisation", ghl: "payer_organisation", kind: "text" },
  { db: "award_letter_date", ghl: "award_letter_date", kind: "date" },
  { db: "hours_allowed", ghl: "hours_allowed", kind: "number" },
  { db: "hours_allowed_period", ghl: "hours_allowed_period", kind: "option", options: ["week", "month", "year"] },
  { db: "atw_adviser_name", ghl: "atw_adviser_name", kind: "text" },
  { db: "atw_adviser_email", ghl: "atw_adviser_email", kind: "email" }
];
var LEDGER_FIELDS = [
  { db: "reference", ghl: "entry_reference", kind: "text" },
  { db: "entry_type", ghl: "entry_type", kind: "option", options: LEDGER_TYPE },
  { db: "direction", ghl: "direction", kind: "option", options: LEDGER_DIRECTION },
  { db: "amount", ghl: "amount", kind: "money" },
  { db: "minutes", ghl: "minutes", kind: "number" },
  { db: "entry_date", ghl: "entry_date", kind: "date" },
  { db: "status", ghl: "status", kind: "option", options: LEDGER_STATUS },
  { db: "booking_reference", ghl: "booking_reference", kind: "text" },
  { db: "funding_reference", ghl: "funding_reference", kind: "text" },
  { db: "xero_invoice_id", ghl: "xero_invoice_id", kind: "text" },
  { db: "stripe_payment_id", ghl: "stripe_payment_id", kind: "text" }
];
var round2 = (n) => Math.round(n * 100) / 100;
// GHL phone fields need an international number. UK 07... / 44... become +44...; anything else unusable is left out so the record still syncs.
function ukPhone(v) {
  const s = String(v).trim().replace(/[^\d+]/g, "");
  if (/^\+\d{8,15}$/.test(s)) return s;
  if (/^00\d{8,15}$/.test(s)) return "+" + s.slice(2);
  if (/^44\d{9,10}$/.test(s)) return "+" + s;
  if (/^0\d{9,10}$/.test(s)) return "+44" + s.slice(1);
  return null;
}
function toGhl(row, fields) {
  const out = {};
  for (const f of fields) {
    const v = row[f.db];
    if (v === void 0 || v === null || v === "") continue;
    switch (f.kind) {
      case "number": { const n = Number(v); if (Number.isFinite(n)) out[f.ghl] = n; break; }
      case "money": { const n = Number(v); if (Number.isFinite(n)) out[f.ghl] = { currency: "default", value: round2(n) }; break; }
      case "option": if (f.options?.includes(String(v))) out[f.ghl] = String(v); break;
      case "options": { const arr = (Array.isArray(v) ? v : [v]).map(String).filter((x) => f.options?.includes(x)); if (arr.length) out[f.ghl] = arr; break; }
      case "date": out[f.ghl] = String(v).slice(0, 10); break;
      case "phone": { const ph = ukPhone(v); if (ph) out[f.ghl] = ph; break; }
      default: out[f.ghl] = String(v);
    }
  }
  return out;
}
var BASE = "https://services.leadconnectorhq.com";
var VERSION = "2021-07-28";
function ghlClient(token, locationId = GHL_LOCATION_ID) {
  const call = async (method, path, body) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${token}`, Version: VERSION, Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : void 0 });
      if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 500 * 2 ** attempt)); continue; }
      const text = await res.text();
      const json = text ? JSON.parse(text) : {};
      if (!res.ok) throw new Error(`GHL ${method} ${path} -> ${res.status}: ${text.slice(0, 600)}`);
      return json;
    }
    throw new Error(`GHL ${method} ${path} -> rate limited`);
  };
  return {
    async upsertRecord(object, uniqueKey, row, fields) {
      const key = OBJECT_KEYS[object];
      const props = toGhl(row, fields);
      const ref = props[uniqueKey];
      const found = await call("POST", `/objects/${key}/records/search`, { locationId, page: 1, pageLimit: 100, query: String(ref) });
      const hit = (found.records || []).find((r) => String(r.properties?.[uniqueKey]).toLowerCase() === String(ref).toLowerCase());
      if (hit) { await this.updateRecord(object, hit.id, row, fields); return { id: hit.id }; }
      try {
        const made = await call("POST", `/objects/${key}/records`, { locationId, properties: props });
        return { id: made.record.id };
      } catch (e) {
        // Two syncs of a brand-new row can race (insert + immediate update): the loser finds the record and updates it instead
        if (!/same value/i.test(String(e))) throw e;
        // the CRM names the existing record in the error: use it straight away (its search can lag behind a create by several seconds)
        const named = String(e).match(/"conflictingRecordId"\s*:\s*"([A-Za-z0-9]+)"/)?.[1];
        if (named) { await this.updateRecord(object, named, row, fields); return { id: named }; }
        await new Promise((r) => setTimeout(r, 1500));
        const again = await call("POST", `/objects/${key}/records/search`, { locationId, page: 1, pageLimit: 100, query: String(ref) });
        const twin = (again.records || []).find((r) => String(r.properties?.[uniqueKey]).toLowerCase() === String(ref).toLowerCase());
        if (!twin) throw e;
        await this.updateRecord(object, twin.id, row, fields);
        return { id: twin.id };
      }
    },
    async updateRecord(object, id, row, fields) {
      const props = toGhl(row, fields);
      try { await call("PUT", `/objects/${OBJECT_KEYS[object]}/records/${id}?locationId=${locationId}`, { properties: props }); }
      catch (e) {
        // GHL accepts multi-option fields on create but rejects them on update ("unexpected format"): resend without them
        const multi = fields.filter((f) => f.kind === "options").map((f) => f.ghl);
        if (!/unexpected format/i.test(String(e)) || !multi.some((k) => k in props)) throw e;
        for (const k of multi) delete props[k];
        await call("PUT", `/objects/${OBJECT_KEYS[object]}/records/${id}?locationId=${locationId}`, { properties: props });
      }
    },
    async upsertContact(c) {
      const r = await call("POST", "/contacts/upsert", { locationId, country: "GB", ...c });
      return r.contact.id;
    },
    async addTags(contactId, tags) { await call("POST", `/contacts/${contactId}/tags`, { tags }); },
    async removeTags(contactId, tags) { await call("DELETE", `/contacts/${contactId}/tags`, { tags }); },
    async relate(assoc, firstRecordId, secondRecordId) {
      try { await call("POST", "/associations/relations", { locationId, associationId: ASSOCIATIONS[assoc].id, firstRecordId, secondRecordId }); }
      catch (e) { if (!/already|exist|duplicate/i.test(String(e))) throw e; }
    },
    async saveBusiness(id, b) {
      if (id) { await call("PUT", `/businesses/${id}`, b); return id; }
      const r = await call("POST", "/businesses/", { locationId, ...b });
      return (r.business || r.buiseness || r).id;
    },
    async linkContactsToBusiness(ids, businessId) {
      for (let i = 0; i < ids.length; i += 50) await call("POST", "/contacts/bulk/business", { locationId, ids: ids.slice(i, i + 50), businessId });
    }
  };
}

var db = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
var ghl = ghlClient(Deno.env.get("GHL_TOKEN"));
var TABLES = ["bookings", "funding_accounts", "ledger_entries", "organisations"];
Deno.serve(async (req) => {
  // only the system's own calls carry this key (private.call_fn adds it); anyone else is refused
  const { data: keyOk } = await db.rpc("job_key_ok", { p_key: req.headers.get("x-job-key") ?? "" });
  if (keyOk !== true) return new Response(JSON.stringify({ error: "not allowed" }), { status: 403, headers: { "Content-Type": "application/json" } });
  const p = await req.json().catch(() => ({}));
  const table = String(p.table || "");
  const rowId = String(p.id || p.record?.id || "");
  if (!TABLES.includes(table) || !/^[0-9a-f-]{36}$/.test(rowId)) return new Response("bad request", { status: 400 });
  const { data: r } = await db.from(table).select("*").eq("id", rowId).maybeSingle();
  if (!r) return new Response("not found", { status: 404 });
  try {
    if (table === "organisations") {
      const id = await syncOrganisation(r);
      await log(table, r.id, id, true);
    } else if (table === "bookings") {
      let id;
      try { id = await upsert("booking", "booking_reference", r, BOOKING_FIELDS); }
      catch (e) {
        // GHL validates phone numbers strictly; never let a bad phone stop the booking reaching GHL
        if (!r.client_phone || !/phone/i.test(String(e))) throw e;
        id = await upsert("booking", "booking_reference", { ...r, client_phone: null }, BOOKING_FIELDS);
      }
      if (r.ghl_record_id !== id) await db.from("bookings").update({ ghl_record_id: id }).eq("id", r.id);
      const people = await contactIds([r.client_id, r.interpreter_id, r.coworker_id, r.booker_id]);
      if (people[0]) await ghl.relate("bookingClient", people[0], id);
      if (people[1]) await ghl.relate("bookingInterpreter", people[1], id);
      if (people[2]) await ghl.relate("bookingCoworker", people[2], id);
      if (people[3]) await ghl.relate("bookingBooker", people[3], id);
      if (r.funding_id) {
        const { data: f } = await db.from("funding_accounts").select("ghl_record_id").eq("id", r.funding_id).single();
        if (f?.ghl_record_id) await ghl.relate("bookingFunding", id, f.ghl_record_id);
      }
      const company = await companyId(r.organisation_id);
      if (company) await ghl.relate("organisationBooking", company, id);
      await log(table, r.id, id, true);
    } else if (table === "funding_accounts") {
      const id = await upsert("funding", "funding_reference", r, FUNDING_FIELDS);
      if (r.ghl_record_id !== id) await db.from("funding_accounts").update({ ghl_record_id: id }).eq("id", r.id);
      const [holder] = await contactIds([r.holder_id]);
      if (holder) await ghl.relate("fundingHolder", holder, id);
      // renewal reminders: tag the holder (funding-renewal-90/60/30); the CRM workflow on that tag sends the email
      if (holder && [90, 60, 30].includes(Number(r.renewal_reminder_days))) await ghl.addTags(holder, [`funding-renewal-${Number(r.renewal_reminder_days)}`]);
      // renewed (new end date): clear the tags so the next cycle's reminders fire again
      if (holder && r.renewal_reminder_days === 0) await ghl.removeTags(holder, ["funding-renewal-90", "funding-renewal-60", "funding-renewal-30"]).catch(() => {});
      const company = await companyId(r.organisation_id);
      if (company) await ghl.relate("organisationFunding", company, id);
      await log(table, r.id, id, true);
    } else {
      const id = await upsert("ledger", "entry_reference", r, LEDGER_FIELDS);
      if (r.ghl_record_id !== id) await db.from("ledger_entries").update({ ghl_record_id: id }).eq("id", r.id);
      const { data: b } = await db.from("bookings").select("ghl_record_id").eq("id", r.booking_id).maybeSingle();
      const { data: f } = await db.from("funding_accounts").select("ghl_record_id").eq("id", r.funding_id).maybeSingle();
      if (b?.ghl_record_id) await ghl.relate("ledgerBooking", b.ghl_record_id, id);
      if (f?.ghl_record_id) await ghl.relate("ledgerFunding", f.ghl_record_id, id);
      await log(table, r.id, id, true);
    }
    return ok("synced");
  } catch (e) {
    await log(table, r.id, null, false, String(e), null);
    return new Response(String(e), { status: 500 });
  }
});

// Organisation -> GHL Company, then link everyone in the organisation to it.
async function syncOrganisation(o) {
  const body = { name: o.name };
  if (o.invoice_email) body.email = o.invoice_email;
  if (o.billing_address) body.address = o.billing_address;
  const notes = [o.contract_reference && `Contract ${o.contract_reference}`, o.default_po && `Default PO ${o.default_po}`].filter(Boolean).join(" · ");
  if (notes) body.description = notes;
  const id = await ghl.saveBusiness(o.ghl_company_id, body);
  if (o.ghl_company_id !== id) await db.from("organisations").update({ ghl_company_id: id }).eq("id", o.id);
  const { data: members } = await db.from("people").select("id").eq("organisation_id", o.id);
  const ids = (await contactIds((members || []).map((m) => m.id))).filter(Boolean);
  if (ids.length) await ghl.linkContactsToBusiness(ids, id);
  return id;
}
async function companyId(orgId) {
  if (!orgId) return null;
  const { data: o } = await db.from("organisations").select("*").eq("id", orgId).maybeSingle();
  if (!o) return null;
  if (o.ghl_company_id) return o.ghl_company_id;
  try { return await syncOrganisation(o); }
  catch (e) { await log("organisations", o.id, null, false, String(e), null); return null; } // never block a booking sync on the Company step
}
async function upsert(object, key, r, fields) {
  if (r.ghl_record_id) { await ghl.updateRecord(object, String(r.ghl_record_id), r, fields); return String(r.ghl_record_id); }
  return (await ghl.upsertRecord(object, key, r, fields)).id;
}
async function contactIds(ids) {
  const out = [];
  for (const id of ids) {
    if (!id) { out.push(null); continue; }
    const { data: person } = await db.from("people").select("*").eq("id", id).single();
    if (!person) { out.push(null); continue; }
    if (person.ghl_contact_id) { out.push(person.ghl_contact_id); continue; }
    if (!person.email && !person.phone) { out.push(null); continue; }
    const cid = await ghl.upsertContact({ email: person.email, phone: person.phone, firstName: person.first_name, lastName: person.last_name });
    await db.from("people").update({ ghl_contact_id: cid }).eq("id", person.id);
    out.push(cid);
  }
  return out;
}
async function log(object, platform_id, ghl_id, ok2, error, payload) {
  await db.from("sync_log").insert({ direction: "to_ghl", object, platform_id, ghl_id, ok: ok2, error, payload });
}
var ok = (m) => new Response(JSON.stringify({ ok: true, m }), { headers: { "content-type": "application/json" } });
