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
const ROUTES = ["home", "payg", "work", "talk", "org", "lsp"];
// GHL contact custom field ids (ClickBSL sub-account)
const CF = { nrcpd: "Jqn5D29bKfUNQD0GKafi", basePostcode: "qVZLXfZfzTGKz2Prwib1", travelRadius: "8reFIsueuud0YxaL9OGR" };
const FILES = ["award_letter", "budget_breakdown", "portal_screenshot", "adviser_contact"];
const CONTACT_PREF = ["email", "sms", "whatsapp_video"];

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "content-type": "application/json" } });
const s = (v: FormDataEntryValue | null, max = 2000) => (typeof v === "string" ? v.trim().slice(0, max) : "");

async function ghl(method: string, path: string, body?: unknown) {
  const res = await fetch(GHL + path, { method, headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await res.text();
  if (!res.ok) throw new Error(`GHL ${path} ${res.status}: ${t.slice(0, 200)}`);
  return t ? JSON.parse(t) : {};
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
  if (route === "lsp" && !d("lsp_role")) errors.push("Role is missing");
  if (errors.length) return json({ ok: false, errors }, 422);

  const reference = "CBSL-" + ({ home: "H", payg: "P", work: "W", talk: "C", org: "O", lsp: "L" } as Record<string, string>)[route] + "-" + Date.now().toString(36).toUpperCase().slice(-6);
  const pref = CONTACT_PREF.includes(d("contact_pref")) ? d("contact_pref") : "email";
  const phone = d("phone", 40);

  // 1. person (client routes only; organisation enquiries and interpreter applicants live in GHL until approved)
  const clientRoute = ["home", "payg", "work", "talk"].includes(route);
  const { data: existing } = await db.from("people").select("id, ghl_contact_id").eq("email", email).maybeSingle();
  let personId = existing?.id as string | undefined;
  if (!personId && clientRoute) {
    const { data, error } = await db.from("people").insert({ email, first_name: d("first_name"), last_name: d("last_name"), phone: phone || null, contact_preference: pref }).select("id").single();
    if (error) return json({ ok: false, errors: [error.message] }, 500);
    personId = data.id;
  }

  // 2. documents
  const uploaded: string[] = [];
  for (const k of FILES) {
    const file = f.get(k);
    if (!(file instanceof File) || !file.size) continue;
    if (file.size > 10 * 1024 * 1024) return json({ ok: false, errors: [`${k} is larger than 10MB`] }, 413);
    const path = `${reference}/${k}-${file.name.replace(/[^\w.\-]+/g, "_").slice(-80)}`;
    const { error } = await db.storage.from("signup-uploads").upload(path, file, { contentType: file.type || "application/octet-stream" });
    if (!error) uploaded.push(path);
  }

  // 3. summary text (used for the funding notes and the GHL note)
  const lines: string[] = [`Web sign-up ${reference} (${({ home: "Home subscription", payg: "Pay as you go", work: "Work mode / Access to Work", talk: "Talk to us first", org: "Organisation enquiry", lsp: "Interpreter / CSW application" } as Record<string, string>)[route]})`];
  const add = (label: string, v?: string) => { if (v) lines.push(`${label}: ${v}`); };
  if (plan) add("Plan", `${plan.name}, £${plan.price}/month`);
  if (pack) add("Minute pack", `${pack.mins} minutes, £${pack.price}`);
  if (route === "work") add("AtW status", ATW[d("atw_status")]);
  add("Name", `${d("first_name")} ${d("last_name")}`); add("Email", email); add("Mobile", phone);
  add("Contact by", pref);
  if (route === "home") add("Delivery address", [d("addr1"), d("addr2"), d("town"), d("postcode").toUpperCase()].filter(Boolean).join(", "));
  if (route === "work") add("Home address", [d("address"), d("town"), d("postcode").toUpperCase()].filter(Boolean).join(", "));
  add("Device", d("device")); add("Install help", d("install_help"));
  add("Job title", d("job_title")); add("Employer", d("employer")); add("Employer email", d("employer_email")); add("Workplace", d("employer_address"));
  add("Hours a week", d("hours")); add("Start date", d("start_date")); add("Barriers", d("barriers")); add("Why ClickBSL", d("why"));
  add("Organisation", d("organisation")); add("Sector", d("sector")); add("Interested in", d("needs").split("|").join(", ")); add("How often", d("frequency"));
  add("Role", d("lsp_role")); add("NRCPD number", d("nrcpd_number")); add("Base postcode", route === "lsp" ? d("postcode").toUpperCase() : "");
  add("Travel radius (miles)", d("travel_radius")); add("Work wanted", d("work_types").split("|").join(", ")); add("Specialisms", d("specialisms").split("|").join(", ")); add("Checks held", d("checks_held").split("|").join(", "));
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

  // 5. GHL contact, tags and note
  try {
    const tags = ["web-signup", `signup-${route}`];
    if (plan) tags.push(`plan-${d("plan")}`);
    if (pack) tags.push(`payg-${pack.mins}`);
    if (route === "work") tags.push(`atw-${d("atw_status").replace(/_/g, "-")}`);
    if (d("marketing") === "yes") tags.push("marketing-opt-in");
    if (route === "org") { tags.push("org-enquiry"); if (d("sector")) tags.push("sector-" + d("sector").toLowerCase().split(/[ ,]+/)[0]); }
    if (route === "lsp") { tags.push("lsp-applicant"); if (/RSLI/.test(d("lsp_role"))) tags.push("lsp-rsli"); if (/TSLI/.test(d("lsp_role"))) tags.push("lsp-tsli"); if (/CSW/.test(d("lsp_role"))) tags.push("lsp-csw"); if (/Deaf/.test(d("lsp_role"))) tags.push("lsp-deaf-interpreter"); }
    const customFields = route === "lsp" ? [
      d("nrcpd_number") && { id: CF.nrcpd, field_value: d("nrcpd_number") },
      d("postcode") && { id: CF.basePostcode, field_value: d("postcode").toUpperCase() },
      d("travel_radius") && { id: CF.travelRadius, field_value: Number(d("travel_radius")) || 0 },
    ].filter(Boolean) : undefined;
    const addr = route === "home" ? { address1: [d("addr1"), d("addr2")].filter(Boolean).join(", "), city: d("town"), postalCode: d("postcode").toUpperCase() }
      : route === "work" ? { address1: d("address"), city: d("town"), postalCode: d("postcode").toUpperCase() }
      : route === "lsp" ? { postalCode: d("postcode").toUpperCase() } : {};
    const r = await ghl("POST", "/contacts/upsert", { locationId: LOCATION_ID, country: "GB", firstName: d("first_name"), lastName: d("last_name"), email, phone: phone || undefined, source: route === "org" ? "clickbsl.com organisation enquiry" : route === "lsp" ? "clickbsl.com interpreter application" : "clickbsl.com sign-up", tags, companyName: d("organisation") || undefined, customFields, ...addr });
    const cid = r.contact?.id;
    if (cid) {
      if (personId && !existing?.ghl_contact_id) await db.from("people").update({ ghl_contact_id: cid }).eq("id", personId).is("ghl_contact_id", null);
      let note = summary;
      if (uploaded.length) {
        const { data: urls } = await db.storage.from("signup-uploads").createSignedUrls(uploaded, 60 * 60 * 24 * 30);
        note += "\n\nDocument links (valid 30 days):\n" + (urls || []).map((u) => u.signedUrl).join("\n");
      }
      await ghl("POST", `/contacts/${cid}/notes`, { body: note });
    }
  } catch (e) { console.error(String(e)); }

  return json({ ok: true, reference });
});
