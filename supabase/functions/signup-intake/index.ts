// signup-intake: receives the clickbsl.com /start-here flow, Contact, Organisations and Interpreters forms (multipart/form-data).
// Client routes write the person + a pending funding account to Supabase (ghl-sync then mirrors the funding record into GHL).
// Every route upserts the GHL contact with tags that start the GHL workflows and adds a note with the full answers.
// Access to Work documents go to the private "signup-uploads" bucket.
// Public endpoint (no JWT): protected by validation, a honeypot field and size limits.
import { createClient } from "npm:@supabase/supabase-js@2.46.1";

const LOCATION_ID = "igY5C7yCUh8I0RGTFMWz";
const GHL = "https://services.leadconnectorhq.com";
const PLANS: Record<string, { name: string; price: number }> = {
  everyday: { name: "Everyday", price: 225 }, freedom: { name: "Freedom", price: 279 }, independent: { name: "Independent+", price: 399 },
};
const PACKS: Record<string, { mins: number; price: number }> = { payg15: { mins: 15, price: 30 }, payg60: { mins: 60, price: 120 }, payg120: { mins: 120, price: 240 } };
const ATW: Record<string, string> = {
  has_budget: "Has an AtW budget for ClickBSL", budget_other: "Has an AtW budget, not yet for ClickBSL", no_budget: "No AtW budget, needs help applying",
};
const ROUTES = ["home", "payg", "work", "talk", "org", "lsp", "book"];
// bookings from the Get started flow (same rules as the booking-intake function)
const B = {
  service: ["onsite", "remote"], appointment: ["medical", "work", "education", "legal", "social_care", "other"], repeats: ["once", "weekly", "fortnightly", "monthly"],
  platform: ["clickbsl_video", "zoom", "teams", "google_meet", "phone"], pref: ["any", "specific", "female", "male"],
  funding: ["atw", "employer", "public_body", "minutes", "subscription", "self_pay"], support: ["interpreter", "csw", "note_taker"],
};
const pick = (v: string, list: string[], fb: string | null = null) => (list.includes(v) ? v : fb);
// GHL contact custom field ids (ClickBSL sub-account)
const CF = { nrcpd: "Jqn5D29bKfUNQD0GKafi", basePostcode: "qVZLXfZfzTGKz2Prwib1", travelRadius: "8reFIsueuud0YxaL9OGR" };
// Interpreter / CSW application fields (folders: LSP Application, Registration, Compliance, Documents, References & Declaration)
const LSP = {
  appType: "Zhq5XJJP7THvrwg2xOEN", appRef: "Vx4Hd7pyUqLJUzJURxWa", appDate: "KLW5ZkSPzyGcCLo2JNLi", ni: "P03n1svzwbJorOmvCDEW",
  lspType: "zYBLh3MGVh7GR8fc6zbF", areas: "ElcQCMCpGlMyC5TYgaTJ", work: "pvXtABW2Ulsq9CbjP8fk", spec: "Rh6ZkgJRP5RfXx5GfNRz",
  avail: "EDVmlr6MDNXmiF0nwDtZ", startDate: "O0dQOMiUi6E7aLuYugDg",
  memberships: "N0egVdQ1eq7IwPC3nng9", membNo: "1MaUJGTaZfNimRs5S3wl", membExpiry: "AgSfyJsJmltjfT2ZouOT", membAdditional: "6tRiae0iVQMAAaaOQ4Za",
  nrcpdExpiry: "tlW3qcmOo2zTYLhQiUO4", insExpiry: "AQEkqYp7ZjkwZWmokm3t", dbsExpiry: "ru7LzCf8FKjfKEf33nVv",
  dbsLevel: "xSa881ZNDfymvIhcu8gq", dbsUpdate: "7ENrrMSx771SM1bM6KkJ", dbsNo: "qtnbdjv5kLz8heYqn1KD",
  ref1Name: "rTPactTaZjPH1RDgHa1b", ref1Org: "TDs5vlu5wi5IchuhwdOR", ref1Email: "prOTcWKRushte9bxZ2Vu",
  ref2Name: "eM2X0bl18VbgNyGeJLoG", ref2Org: "Nhd41tinBqEyzSnaPjxC", ref2Email: "jU3AGoVlJOHnC9zN2GA5",
  signedBy: "CnSYEgTK0oresXZ1HxoL", signedDate: "nRbCLdhxjbNdz4zed1Xh",
};
// form file input -> GHL FILE_UPLOAD custom field
const LSP_FILES: Record<string, { field: string; label: string }> = {
  membership_card: { field: "KgHSg3XEiN7P7mULWIiV", label: "Membership card" },
  pi_certificate: { field: "4J5PCXBy0eELpoP6IMxd", label: "PI insurance certificate" },
  dbs_certificate: { field: "kEzfXpCiIukooawVXN9Q", label: "DBS certificate" },
  passport: { field: "8AwvNEpfyX2vuz311vhV", label: "Passport" },
  qualifications: { field: "BJpjcAOzC5lPtVeHXxz7", label: "Qualification certificate" },
  cv: { field: "f28rSziCkwweWQ7RumYy", label: "CV" },
  id_photo: { field: "24P2gQpxvcly2MRLLZ1f", label: "ID badge photo" },
  signature: { field: "JBc2K3nVsD35eAU5xEHb", label: "Signature" },
};
const FILES = ["award_letter", "budget_breakdown", "portal_screenshot", "adviser_contact"];
const CONTACT_PREF = ["email", "sms", "whatsapp_video"];

// New-applicant alert (Sabrina, 18 Dec 2026). Recipients can be changed without a deploy in app_settings key 'applications' -> {"alert_to": ["a@b.com"]}.
const APP_ALERT_TO = ["sabrina@positivesigns.uk"];
const BOOKINGS_DASHBOARD = "https://pages.clickbsl.com/preview/RbgpmRzXmhmXUh2GkwZO#applications";
const CRM_CONTACT = (id: string) => `https://app.clickmovements.com/v2/location/${LOCATION_ID}/contacts/detail/${id}`;
const LOGO = "https://assets.cdn.filesafe.space/jWVYkhK8m7JctGKdVpG4/media/de763ecc-6098-461a-9899-d89da1ae49da.png";
const h = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const ukDay = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : v);

// branded staff email (same layout as the booking and document emails in send-messages)
function applicationAlert(a: { name: string; first: string; type: string; ref: string; rows: [string, string][]; checks: string[]; crmId?: string }) {
  const subject = `New application: ${a.name}, ${a.type}`;
  const rows = a.rows.filter(([, v]) => v).map(([k, v], i) => `<tr><td style="padding:9px 14px;font-size:13px;color:#4A5878;vertical-align:top;${i ? "border-top:1px solid #e3e9f4;" : ""}">${h(k)}</td><td style="padding:9px 14px;font-size:14px;font-weight:bold;color:#04193f;${i ? "border-top:1px solid #e3e9f4;" : ""}">${h(v)}</td></tr>`).join("");
  const checks = a.checks.length ? `<div style="margin:16px 0 0;padding:12px 14px;border-radius:10px;background:#FDEAF3;color:#04193f;font-size:14px"><b style="color:#C2006A">To check</b><ul style="margin:6px 0 0;padding-left:18px">${a.checks.map((c) => `<li style="margin:3px 0">${h(c)}</li>`).join("")}</ul></div>` : "";
  const html = `<div style="background:#f3f6fb;padding:24px 0;font-family:Montserrat,Arial,sans-serif;color:#04193f"><table role="presentation" width="100%" style="max-width:560px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
    <tr><td style="height:6px;background:#E6007E"></td></tr>
    <tr><td style="padding:24px 28px"><img src="${LOGO}" alt="ClickBSL" style="height:32px">
    <p style="margin:18px 0 0;font-size:12px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:#C2006A">New application</p>
    <h2 style="margin:4px 0 6px">${h(a.name)}</h2>
    <p style="margin:0 0 16px">Hi ${h(a.first)}, someone has just applied to work with ClickBSL as ${/^[aeiou]/i.test(a.type) ? "an" : "a"} <b>${h(a.type)}</b>. Their reference is <b>${h(a.ref)}</b>.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #d6e0f0;border-radius:12px;border-collapse:separate">${rows}</table>
    ${checks}
    <p style="margin:20px 0 8px"><a href="${BOOKINGS_DASHBOARD}" style="background:#E6007E;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;display:inline-block">Open Applications</a></p>
    ${a.crmId ? `<p style="margin:0;font-size:14px"><a href="${CRM_CONTACT(a.crmId)}" style="color:#004899">See their documents on the CRM contact</a></p>` : ""}
    <p style="color:#5a6b86;font-size:13px;margin:18px 0 0">They're listed as <b>New</b> in the Bookings dashboard under Interpreters, CSWs &amp; note-takers → Applications. Check their registration, DBS, insurance and right to work, then use Approve &amp; add, On hold or Reject.</p></td></tr>
    <tr><td style="background:#04193f;color:#fff;padding:14px 28px;font-size:12px">ClickBSL · BSL interpreting and communication support</td></tr></table></div>`;
  return { subject, html };
}

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST, OPTIONS" };
// "2026-02-31" is not a real date; Date would roll it over to March
const realDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + "T12:00:00Z").toISOString().slice(0, 10) === v;
// now in UK time as "YYYY-MM-DD HH:MM", to compare with the form's date and time
const londonNow = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date()).replace(",", "");
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "content-type": "application/json" } });
const s = (v: FormDataEntryValue | null, max = 2000) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function ghl(method: string, path: string, body?: unknown) {
  const res = await fetch(GHL + path, { method, headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text();
  if (!res.ok) throw new Error(`GHL ${path} ${res.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : {};
}

// the CRM contact of someone who already works with us, without changing it; made from our own record if there isn't one
// deno-lint-ignore no-explicit-any
async function workerContact(p: any, email: string) {
  if (p.ghl_contact_id) return { id: p.ghl_contact_id };
  const found = await ghl("GET", `/contacts/search/duplicate?locationId=${LOCATION_ID}&email=${encodeURIComponent(email)}`);
  if (found?.contact?.id) return found.contact;
  return (await ghl("POST", "/contacts/upsert", { locationId: LOCATION_ID, country: "GB", email, firstName: p.first_name || undefined, lastName: p.last_name || undefined, phone: p.phone || undefined, source: "ClickBSL portal" })).contact;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ ok: false, errors: ["POST only"] }, 405);
  let f: FormData;
  try { f = await req.formData(); } catch { return json({ ok: false, errors: ["Could not read the form"] }, 400); }
  if (s(f.get("website"))) return json({ ok: true, reference: "CBSL-OK" }); // honeypot: pretend success

  const route = s(f.get("route"));
  const d = (k: string, max?: number) => s(f.get(k), max);
  const errors: string[] = [];
  if (!ROUTES.includes(route)) errors.push("Unknown option");
  const email = d("email", 200).toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) errors.push("Email is not valid");
  if (!d("first_name")) errors.push("First name is missing");
  if (!d("last_name")) errors.push("Last name is missing");
  if (d("consent") !== "yes") errors.push("Consent is missing");
  const plan = PLANS[d("plan")], pack = PACKS[d("pack")];
  if (route === "home" && !plan) errors.push("Choose a plan");
  if (route === "payg" && !pack) errors.push("Choose a minute pack");
  if (route === "work" && !ATW[d("atw_status")]) errors.push("Choose your Access to Work status");
  if (route === "org" && !d("organisation")) errors.push("Organisation is missing");
  if (route === "book") {
    if (!B.service.includes(d("service"))) errors.push("Choose online or in person");
    const sd = d("start_date"), stm = d("start_time"), dur = Number(d("duration_minutes"));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sd) || !realDate(sd)) errors.push("Date is missing or not a real date");
    else if (/^([01]\d|2[0-3]):[0-5]\d$/.test(stm) && `${sd} ${stm}` <= londonNow()) errors.push("The booking needs to be in the future");
    else if (sd > new Date(Date.now() + 730 * 864e5).toISOString().slice(0, 10)) errors.push("Bookings can be made up to two years ahead");
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(stm)) errors.push("Start time is missing");
    if (!(dur > 0)) errors.push("Length is missing");
    else if (dur < 15 || dur > 720) errors.push("Length needs to be between 15 minutes and 12 hours");
    if (d("repeat_until") && (!realDate(d("repeat_until")) || d("repeat_until") < sd)) errors.push("Repeat until date is not valid");
    if (d("service") === "onsite" && !d("postcode")) errors.push("Postcode is missing");
  }
  const lspApp = route === "lsp" && !!d("app_type"); // full application (new site); older short form sends lsp_role only
  if (route === "lsp" && !lspApp && !d("lsp_role")) errors.push("Role is missing");
  if (lspApp) {
    // note-takers follow the CSW rules (DBS, right to work, insurance, 2 referees)
    const ip = d("app_type") === "interpreter", csw = ["csw", "note_taker"].includes(d("app_type"));
    if (!ip && !csw) errors.push("Choose interpreter, CSW or note-taker");
    if (ip && !["RSLI", "TSLI"].includes(d("interpreter_level"))) errors.push("Choose RSLI or TSLI");
    const need = (k: string, label: string) => { if (!d(k)) errors.push(`${label} is missing`); };
    const needFile = (k: string, label: string) => { if (!f.getAll(k).some((x) => x instanceof File && x.size)) errors.push(`${label} is missing`); };
    need("phone", "Mobile number"); need("address", "Street address"); need("town", "Town"); need("postcode", "Postcode");
    need("dob", "Date of birth"); need("ni_number", "National Insurance number"); need("lsp_type", "Type of work"); need("areas", "Areas of work");
    need("availability", "Availability"); need("insurance_expiry", "Insurance expiry"); need("dbs_update", "DBS Update Service");
    need("signed_name", "Signature name"); if (d("declaration") !== "yes") errors.push("Declaration is missing");
    needFile("pi_certificate", "Insurance certificate"); needFile("qualifications", "Qualification certificates"); needFile("cv", "CV"); needFile("id_photo", "ID badge photo");
    if (ip) { need("memberships", "Registration"); need("membership_number", "Membership number"); need("membership_expiry", "Membership expiry");
      needFile("membership_card", "Membership card"); }
    // DBS is compulsory for everyone (Sabrina, 18 Dec 2026); CSWs and note-takers need an Enhanced certificate
    need("dbs_number", "DBS certificate number"); need("dbs_expiry", "DBS expiry"); needFile("dbs_certificate", "DBS certificate");
    if (csw && d("dbs_level") && d("dbs_level") !== "Enhanced") errors.push("CSW and note-taker work needs an Enhanced DBS certificate");
    if (csw) { need("dbs_level", "DBS level"); for (const n of [1, 2]) { need(`ref${n}_name`, `Reference ${n} name`); need(`ref${n}_org`, `Reference ${n} organisation`); need(`ref${n}_email`, `Reference ${n} email`); } }
  }
  if (errors.length) return json({ ok: false, errors }, 422);

  const reference = "CBSL-" + ({ home: "H", payg: "P", work: "W", talk: "C", org: "O", lsp: "L", book: "B" } as Record<string, string>)[route] + "-" + Date.now().toString(36).toUpperCase().slice(-6);
  const pref = CONTACT_PREF.includes(d("contact_pref")) ? d("contact_pref") : "email";
  const phone = d("phone", 40);

  // 1. person (client routes only; organisation enquiries and interpreter applicants live in GHL until approved)
  const clientRoute = ["home", "payg", "work", "talk", "book"].includes(route);
  const { data: existing } = await db.from("people").select("id, ghl_contact_id, first_name, last_name, phone, roles").eq("email", email).maybeSingle();
  // Someone who already works with us: this public form never changes their CRM details, because crm-people-sync copies those
  // (registration, DBS and insurance dates, postcode) onto their record. The answers go in the note for the team to check.
  const isWorker = (p: { roles?: string[] | null } | null) => (p?.roles ?? []).includes("interpreter");
  let worker = isWorker(existing) ? existing : null;
  if (!worker) {
    // the CRM contact with this email can belong to a worker whose own record has a different email
    const { contact } = await ghl("GET", `/contacts/search/duplicate?locationId=${LOCATION_ID}&email=${encodeURIComponent(email)}`).catch((e) => { console.error("worker check", String(e)); return {}; });
    if (contact?.id) {
      const { data: linked } = await db.from("people").select("id, ghl_contact_id, first_name, last_name, phone, roles").eq("ghl_contact_id", contact.id).contains("roles", ["interpreter"]).limit(1).maybeSingle();
      worker = linked;
    }
  }
  const knownWorker = !!worker;
  // An email that's already on file but with a different name is not linked automatically (it could be a shared or mistyped
  // address): the booking/sign-up is saved without a client and flagged for the bookings team to check.
  const norm = (v: unknown) => String(v ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const nameClash = !!existing && (norm(existing.first_name) !== norm(d("first_name")) || (!!norm(existing.last_name) && norm(existing.last_name) !== norm(d("last_name"))));
  let personId = nameClash ? undefined : existing?.id as string | undefined;
  let createdPerson = false;
  if (!existing && clientRoute) {
    const { data, error } = await db.from("people").insert({ email, first_name: d("first_name"), last_name: d("last_name"), phone: phone || null, contact_preference: pref }).select("id").single();
    if (error) return json({ ok: false, errors: [error.message] }, 500);
    personId = data.id; createdPerson = true;
  }

  // 2. documents
  const uploaded: string[] = [];
  const lspFiles: { key: string; file: File }[] = [];
  const fileKeys = route === "lsp" ? Object.keys(LSP_FILES) : FILES;
  let total = 0;
  for (const k of fileKeys) {
    for (const [i, file] of f.getAll(k).entries()) {
      if (!(file instanceof File) || !file.size) continue;
      if (file.size > 10 * 1024 * 1024) return json({ ok: false, errors: [`${file.name} is larger than 10MB`] }, 413);
      total += file.size;
      if (total > 50 * 1024 * 1024) return json({ ok: false, errors: ["Files add up to more than 50MB"] }, 413);
      const path = `${reference}/${k}${i ? "-" + (i + 1) : ""}-${file.name.replace(/[^\w.\-]+/g, "_").slice(-80)}`;
      const { error } = await db.storage.from("signup-uploads").upload(path, file, { contentType: file.type || "application/octet-stream" });
      if (!error) uploaded.push(path); else console.error("upload", path, error.message);
      if (route === "lsp") lspFiles.push({ key: k, file });
    }
  }

  // 3. summary text (used for the funding notes and the GHL note)
  const lines: string[] = [`${route === "book" ? "Web booking" : "Web sign-up"} ${reference} (${({ home: "Home subscription", payg: "Pay as you go", work: "Work mode / Access to Work", talk: "Talk to us first", org: "Organisation enquiry", lsp: "Interpreter / CSW application", book: "Booking request" } as Record<string, string>)[route]})`];
  const add = (label: string, v?: string) => { if (v) lines.push(`${label}: ${v}`); };
  if (plan) add("Plan", `${plan.name}, £${plan.price}/month`);
  if (pack) add("Minute pack", `${pack.mins} minutes, £${pack.price}`);
  if (route === "work") add("AtW status", ATW[d("atw_status")]);
  add("Name", `${d("first_name")} ${d("last_name")}`); add("Email", email); add("Mobile", phone);
  if (nameClash) add("CHECK", `This email is already on file for ${[existing!.first_name, existing!.last_name].filter(Boolean).join(" ")}, so this ${route === "book" ? "booking" : "sign-up"} was NOT linked to them. Check who it's for and link it by hand.`);
  if (knownWorker) add("CHECK", "This person already works with us, so their contact details, documents and dates were NOT changed. Check with them before updating anything.");
  add("Contact by", pref);
  if (route === "home") add("Delivery address", [d("addr1"), d("addr2"), d("town"), d("postcode").toUpperCase()].filter(Boolean).join(", "));
  if (route === "work") add("Home address", [d("address"), d("town"), d("postcode").toUpperCase()].filter(Boolean).join(", "));
  add("Device", d("device")); add("Install help", d("install_help"));
  add("Job title", d("job_title")); add("Employer", d("employer")); add("Employer email", d("employer_email")); add("Workplace", d("employer_address"));
  add("Hours a week", d("hours")); if (route !== "book") add("Start date", d("start_date")); add("Barriers", d("barriers")); add("Why ClickBSL", d("why"));
  add("Organisation", d("organisation")); add("Sector", d("sector")); add("Interested in", d("needs").split("|").join(", ")); add("How often", d("frequency"));
  if (route === "book") {
    add("Service", d("service") === "onsite" ? "In person" : "Online"); add("Support", ({ csw: "CSW", note_taker: "Electronic note-taker" } as Record<string, string>)[d("support_type")] || "Interpreter"); add("For", d("who"));
    add("Appointment", d("appointment_type")); if (d("booking_purpose")) add("Booking", d("booking_purpose").replace(/_/g, " ")); if (d("summary")) add("Summary", d("summary", 300)); add("When", `${d("start_date")} ${d("start_time")}, ${d("duration_minutes")} min, repeats ${d("repeats") || "once"}${d("repeats") && d("repeats") !== "once" ? (d("repeat_count") ? `, ${d("repeat_count")} sessions` : d("repeat_until") ? `, until ${d("repeat_until")}` : ", until cancelled") : ""}`);
    add("Where", [d("address"), d("town"), d("postcode").toUpperCase(), d("ask_for") && `ask for ${d("ask_for")}`].filter(Boolean).join(", "));
    add("Platform", d("platform")); add("Meeting link", d("meeting_link")); add("Phone call to", d("call_number"));
    add("Interpreter preference", [d("interpreter_preference"), d("preferred_interpreter")].filter(Boolean).join(": "));
    add("Paid by", d("funding_type")); add("AtW reference", d("atw_reference")); add("PO", d("po_number")); add("Invoice email", d("invoice_email"));
    add("Deaf person", d("deaf_person_name"));
    if (d("funding_type") === "self_pay") add("ACTION", "Self-pay: send the price and a card payment link before confirming");
  }
  if (lspApp) {
    const yn = (v: string) => v.split("|").join(", ");
    add("Application", ({ interpreter: "Interpreter", csw: "CSW", note_taker: "Electronic note-taker" } as Record<string, string>)[d("app_type")]);
    add("Interpreter level", d("app_type") === "interpreter" ? d("interpreter_level") : "");
    add("Address", [d("address"), d("town"), d("postcode").toUpperCase()].filter(Boolean).join(", "));
    add("Date of birth", d("dob")); add("NI number", d("ni_number").toUpperCase());
    add("Works as", yn(d("lsp_type"))); add("Areas keen to work in", yn(d("areas")));
    add("Registrations / memberships", yn(d("memberships"))); add("Membership number", d("membership_number")); add("Membership expiry", d("membership_expiry"));
    add("Other memberships", d("additional_memberships", 3000));
    add("Availability", yn(d("availability"))); add("Can start", d("start_date"));
    add("Insurance expiry", d("insurance_expiry"));
    add("DBS level", d("dbs_level")); add("DBS Update Service", d("dbs_update")); add("DBS number", d("dbs_number")); add("DBS expiry", d("dbs_expiry"));
    if (d("dbs_level") && d("dbs_level") !== "Enhanced") add("CHECK", "DBS is not Enhanced");
    for (const [k, label] of [["membership_expiry", "Membership"], ["dbs_expiry", "DBS"], ["insurance_expiry", "Insurance"]]) if (d(k) && d(k) < new Date().toISOString().slice(0, 10)) add("CHECK", `${label} has expired (${d(k)})`);
    for (const n of [1, 2]) add(`Reference ${n}`, [d(`ref${n}_name`), d(`ref${n}_org`), d(`ref${n}_email`)].filter(Boolean).join(", "));
    add("Declaration", d("declaration") === "yes" ? `Agreed, signed "${d("signed_name")}" on ${new Date().toISOString().slice(0, 10)}${f.get("signature") ? " (drawn signature attached)" : ""}` : "");
  }
  add("Role", d("lsp_role")); add("NRCPD number", d("nrcpd_number")); add("Base postcode", route === "lsp" ? d("postcode").toUpperCase() : "");
  add("Travel radius (miles)", d("travel_radius")); add("Work wanted", d("work_types").split("|").join(", ")); if (route === "lsp") add("Gender", d("gender")); add("Specialisms", d("specialisms").split("|").join(", ")); add("Checks held", d("checks_held").split("|").join(", "));
  add("Access needs", [d("access").split("|").join(", "), d("access_other")].filter(Boolean).join("; "));
  add("Message", d("message", 5000));
  add("Marketing opt-in", d("marketing") === "yes" ? "yes" : "no");
  add("Documents", uploaded.map((p) => p.split("/").pop()).join(", "));
  add("Page", d("page")); add("UTM", [d("utm_source"), d("utm_medium"), d("utm_campaign")].filter(Boolean).join(" / "));
  const summary = lines.join("\n");

  // 4. pending funding account (ghl-sync mirrors it into the GHL Funding Accounts object)
  if (["home", "payg", "work"].includes(route)) {
    const funding = route === "home"
      ? { funding_type: "subscription", notes: summary }
      : route === "payg" ? { funding_type: "prepaid_credit", minutes_allowance: pack!.mins, minutes_remaining: pack!.mins, award_amount: pack!.price, notes: summary }
      : { funding_type: "atw", notes: summary };
    const { error } = await db.from("funding_accounts").insert({ reference, holder_id: personId, holder_name: `${d("first_name")} ${d("last_name")}`, status: "pending", ...funding });
    if (error) console.error("funding insert", error.message);
  }

  // 4b. booking (ghl-sync mirrors it into the GHL Bookings object)
  if (route === "book") {
    const dur = Number(d("duration_minutes"));
    const { error } = await db.from("bookings").insert({
      reference, status: "requested", source: "web_form", client_id: personId,
      service: d("service"), support_type: pick(d("support_type"), B.support, "interpreter"), appointment_type: pick(d("appointment_type"), B.appointment, "other"),
      booking_purpose: /^[a-z_]{2,30}$/.test(d("booking_purpose")) ? d("booking_purpose") : null, summary: d("summary", 300) || null,
      start_date: d("start_date"), start_time: d("start_time"), duration_minutes: dur, repeats: pick(d("repeats"), B.repeats, "once"),
      repeat_count: /^\d{1,3}$/.test(d("repeat_count")) ? Number(d("repeat_count")) : null, repeat_until: /^\d{4}-\d{2}-\d{2}$/.test(d("repeat_until")) ? d("repeat_until") : null,
      address: d("address"), town: d("town"), postcode: d("postcode").toUpperCase(), ask_for: d("ask_for"),
      platform: d("service") === "remote" ? pick(d("platform"), B.platform, "clickbsl_video") : null, meeting_link: d("meeting_link"),
      interpreter_preference: pick(d("interpreter_preference"), B.pref, "any"), preferred_interpreter: d("preferred_interpreter"),
      funding_type: pick(d("funding_type"), B.funding), atw_reference: d("atw_reference"), organisation: d("organisation"), po_number: d("po_number"), invoice_email: d("invoice_email"),
      client_name: `${d("first_name")} ${d("last_name")}`.replace(/ -$/, ""), client_email: email, client_phone: phone, deaf_person_name: d("deaf_person_name"),
      contact_preference: pref, interpreters_needed: dur > 60 && pick(d("support_type"), B.support, "interpreter") === "interpreter" ? 2 : 1, // Steve 18 Dec 2026: interpreters over 1 hour co-work; CSWs and note-takers work alone
      notes: [nameClash ? `CHECK: the email is already on file for ${[existing!.first_name, existing!.last_name].filter(Boolean).join(" ")}; not linked automatically.` : "", d("support_type") === "csw" ? "Support type: CSW" : d("support_type") === "note_taker" ? "Support type: electronic note-taker" : "", d("who") ? `Booked for: ${d("who")}` : "", d("call_number") ? `Phone call to: ${d("call_number")}` : "", d("message", 5000)].filter(Boolean).join("\n"),
    });
    if (error) {
      if (createdPerson) await db.from("people").delete().eq("id", personId!); // don't leave a half-made client behind
      console.error("booking insert", error.message);
      return json({ ok: false, errors: ["Sorry, we couldn't save the booking. Please check the details and try again, or email us."] }, 500);
    }
  }

  // 5. GHL contact, tags and note
  try {
    const tags = route === "book" ? ["web-booking", `booking-${d("service")}`] : ["web-signup", `signup-${route}`];
    if (route === "book" && d("funding_type")) tags.push(`booking-funding-${d("funding_type").replace(/_/g, "-")}`);
    if (plan) tags.push(`plan-${d("plan")}`);
    if (pack) tags.push(`payg-${pack.mins}`);
    if (route === "work") tags.push(`atw-${d("atw_status").replace(/_/g, "-")}`);
    if (d("marketing") === "yes") tags.push("marketing-opt-in");
    if (route === "org") { tags.push("org-enquiry"); if (d("sector")) tags.push("sector-" + d("sector").toLowerCase().split(/[ ,]+/)[0]); }
    if (route === "lsp") {
      tags.push("lsp-applicant");
      const roles = d("lsp_role") + "|" + d("lsp_type") + "|" + d("memberships") + "|" + d("interpreter_level") + (d("app_type") === "note_taker" ? "|Notetaker" : "");
      // the level they chose on the form wins; older forms only had the "works as" ticks
      const lvl = d("app_type") === "interpreter" ? d("interpreter_level") : "";
      if (lvl === "RSLI" || (!lvl && /RSLI|Registered Sign/.test(roles))) tags.push("lsp-rsli");
      if (lvl === "TSLI" || (!lvl && /TSLI|Trainee Sign/.test(roles))) tags.push("lsp-tsli");
      // optional; "Prefer not to say" and blank add nothing. lsp-applicants reads these back for the team form
      if (["Female", "Male"].includes(d("gender"))) tags.push(`lsp-gender-${d("gender").toLowerCase()}`);
      if (/CSW|Communication Support/.test(roles)) tags.push("lsp-csw"); if (/Deaf/.test(roles)) tags.push("lsp-deaf-interpreter");
      if (/Notetaker|Speech to Text/.test(roles)) tags.push("lsp-notetaker"); if (/Translator/.test(roles)) tags.push("lsp-translator");
      if (lspApp) tags.push(({ interpreter: "lsp-app-interpreter", csw: "lsp-app-csw", note_taker: "lsp-app-notetaker" } as Record<string, string>)[d("app_type")], "lsp-application-full");
    }
    const today = new Date().toISOString().slice(0, 10);
    const list = (k: string) => d(k) ? d(k).split("|") : [];
    const nrcpd = list("memberships").includes("NRCPD");
    const cfv = (id: string, v: unknown) => (v === "" || v == null || (Array.isArray(v) && !v.length) ? null : { id, field_value: v });
    const customFields = route === "lsp" ? [
      cfv(CF.nrcpd, d("nrcpd_number") || (nrcpd ? d("membership_number") : "")),
      cfv(CF.basePostcode, d("postcode").toUpperCase()),
      d("travel_radius") ? cfv(CF.travelRadius, Number(d("travel_radius")) || 0) : null,
      ...(lspApp ? [
        cfv(LSP.appType, d("app_type") === "interpreter" ? "Interpreter" : "CSW / Notetaker"), cfv(LSP.appRef, reference), cfv(LSP.appDate, today),
        cfv(LSP.ni, d("ni_number").toUpperCase().replace(/\s+/g, "")), cfv(LSP.lspType, list("lsp_type")), cfv(LSP.areas, list("areas")),
        cfv(LSP.work, list("work_types")), cfv(LSP.spec, list("specialisms")), cfv(LSP.avail, list("availability")), cfv(LSP.startDate, d("start_date")),
        cfv(LSP.memberships, list("memberships")), cfv(LSP.membNo, d("membership_number")), cfv(LSP.membExpiry, d("membership_expiry")),
        nrcpd ? cfv(LSP.nrcpdExpiry, d("membership_expiry")) : null, cfv(LSP.membAdditional, d("additional_memberships", 3000)),
        cfv(LSP.insExpiry, d("insurance_expiry")), cfv(LSP.dbsLevel, d("dbs_level")), cfv(LSP.dbsUpdate, d("dbs_update")),
        cfv(LSP.dbsNo, d("dbs_number")), cfv(LSP.dbsExpiry, d("dbs_expiry")),
        cfv(LSP.ref1Name, d("ref1_name")), cfv(LSP.ref1Org, d("ref1_org")), cfv(LSP.ref1Email, d("ref1_email")),
        cfv(LSP.ref2Name, d("ref2_name")), cfv(LSP.ref2Org, d("ref2_org")), cfv(LSP.ref2Email, d("ref2_email")),
        cfv(LSP.signedBy, d("signed_name")), d("declaration") === "yes" ? cfv(LSP.signedDate, today) : null,
      ] : []),
    ].filter(Boolean) : undefined;
    const addr = route === "home" ? { address1: [d("addr1"), d("addr2")].filter(Boolean).join(", "), city: d("town"), postalCode: d("postcode").toUpperCase() }
      : route === "work" ? { address1: d("address"), city: d("town"), postalCode: d("postcode").toUpperCase() }
      : route === "lsp" ? { address1: d("address") || undefined, city: d("town") || undefined, postalCode: d("postcode").toUpperCase(), dateOfBirth: d("dob") || undefined } : {};
    const r = knownWorker ? { contact: await workerContact(worker, email) } : await ghl("POST", "/contacts/upsert", { locationId: LOCATION_ID, country: "GB", firstName: d("first_name"), lastName: d("last_name"), email, source: route === "org" ? "clickbsl.com organisation enquiry" : route === "lsp" ? "clickbsl.com interpreter application" : route === "book" ? "clickbsl.com booking" : "clickbsl.com sign-up", companyName: d("organisation") || undefined, customFields, ...addr });
    const cid = r.contact?.id;
    if (cid && phone && !knownWorker && !r.contact?.phone) {
      try { await ghl("PUT", `/contacts/${cid}`, { phone }); } catch (e) { console.error("crm phone", String(e)); } // another contact may already have this number
    }
    if (cid) {
      // add tags separately: sending tags in the upsert REPLACES the contact's existing tags (found in testing, 2 Dec)
      await ghl("POST", `/contacts/${cid}/tags`, { tags });
      if (personId && !existing?.ghl_contact_id) await db.from("people").update({ ghl_contact_id: cid }).eq("id", personId).is("ghl_contact_id", null);
      let note = summary;
      if (uploaded.length) {
        const { data: urls } = await db.storage.from("signup-uploads").createSignedUrls(uploaded, route === "lsp" ? 60 * 60 * 24 * 365 : 60 * 60 * 24 * 30);
        note += `\n\nDocument links (valid ${route === "lsp" ? "1 year" : "30 days"}):\n` + (urls || []).map((u) => u.signedUrl).join("\n");
      }
      await ghl("POST", `/contacts/${cid}/notes`, { body: note });
      if (lspFiles.length && !knownWorker) {
        // Attach documents to the contact's file fields (same call GHL forms use). Supabase keeps the master copy either way.
        const up = new FormData();
        for (const { key, file } of lspFiles) up.append(`${LSP_FILES[key].field}_${crypto.randomUUID()}`, file, file.name);
        const res = await fetch(`${GHL}/forms/upload-custom-files?contactId=${cid}&locationId=${LOCATION_ID}`, { method: "POST", headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json" }, body: up });
        if (!res.ok) console.error("ghl file upload", res.status, (await res.text()).slice(0, 300));
      }
      if (lspApp) {
        // tell the bookings team (Sabrina) about the new applicant; never fails the application
        try {
          const { data: cfgRow } = await db.from("app_settings").select("value").eq("key", "applications").maybeSingle();
          const to: string[] = Array.isArray(cfgRow?.value?.alert_to) && cfgRow!.value.alert_to.length ? cfgRow!.value.alert_to : APP_ALERT_TO;
          const type = d("app_type") === "interpreter" ? `interpreter${d("interpreter_level") ? " (" + d("interpreter_level") + ")" : ""}` : d("app_type") === "note_taker" ? "electronic note-taker" : "CSW";
          const yn = (k: string) => d(k).split("|").filter(Boolean).join(", ");
          const checks: string[] = [];
          if (d("dbs_level") && d("dbs_level") !== "Enhanced") checks.push(`DBS is ${d("dbs_level")}, not Enhanced`);
          if (d("app_type") === "interpreter" && d("interpreter_level") === "TSLI") checks.push("TSLI: not for operations, mental health, legal or police work");
          if (d("app_type") !== "interpreter") checks.push("Two references to follow up");
          const today = new Date().toISOString().slice(0, 10);
          for (const [k, label] of [["membership_expiry", "Membership (NRCPD or other)"], ["dbs_expiry", "DBS"], ["insurance_expiry", "Insurance"]]) {
            if (d(k) && d(k) < today) checks.unshift(`${label} expired on ${ukDay(d(k))}`);
          }
          checks.push("Right to work before their first job");
          for (const staffEmail of to) {
            const { data: who } = await db.from("people").select("first_name, last_name").eq("email", staffEmail).maybeSingle();
            const staff = await ghl("POST", "/contacts/upsert", { locationId: LOCATION_ID, email: staffEmail, firstName: who?.first_name || undefined, lastName: who?.last_name || undefined, source: "ClickBSL staff alerts" });
            const sid = staff?.contact?.id;
            if (!sid) continue;
            const first = who?.first_name || staff.contact.firstName || staff.contact.firstNameRaw || "there";
            const { subject, html } = applicationAlert({
              name: `${d("first_name")} ${d("last_name")}`.trim(), first, type, ref: reference, crmId: cid, checks,
              rows: [["Applying as", type.replace(/^./, (c) => c.toUpperCase())], ["Email", email], ["Mobile", phone],
                ["Lives in", [d("town"), d("postcode").toUpperCase()].filter(Boolean).join(", ")], ["Areas of work", yn("areas")], ["Specialisms", yn("specialisms")],
                ["Memberships", [yn("memberships"), d("membership_number") ? "no. " + d("membership_number") : "", d("membership_expiry") ? "expires " + ukDay(d("membership_expiry")) : ""].filter(Boolean).join(" · ")],
                ["DBS", [d("dbs_level"), d("dbs_update") === "Yes" ? "on the Update Service" : "", d("dbs_expiry") ? "expires " + ukDay(d("dbs_expiry")) : ""].filter(Boolean).join(" · ")],
                ["Insurance expires", ukDay(d("insurance_expiry"))], ["Can start", ukDay(d("start_date"))]],
            });
            const res = await fetch(`${GHL}/conversations/messages`, { method: "POST", headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-04-15", Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify({ type: "Email", contactId: sid, subject, html }) });
            if (!res.ok) console.error("application alert", staffEmail, res.status, (await res.text()).slice(0, 300));
          }
        } catch (e) { console.error("application alert", String(e)); }
      }
    }
  } catch (e) { console.error(String(e)); }

  return json({ ok: true, reference });
});
