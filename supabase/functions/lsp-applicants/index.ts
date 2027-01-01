// Staff only: lists interpreter / CSW / note-taker applicants from the CRM (tag lsp-applicant) with their application
// details mapped to the fields of the ops "Add interpreter" form, so staff don't retype them.
//   POST {}                                              list applicants, each with status, level and professions
//   POST { action: "set_status", contact_id, status, note? }  status = new | on_hold | rejected | approved
// The status lives on the CRM contact as a tag (lsp-status-on-hold, lsp-status-rejected, lsp-status-approved; none = new),
// with a note saying who changed it and why. Someone already added in the portals counts as approved.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const LOCATION_ID = "igY5C7yCUh8I0RGTFMWz";
const API = "https://services.leadconnectorhq.com";
const CF = {
  nrcpd: "Jqn5D29bKfUNQD0GKafi", basePostcode: "qVZLXfZfzTGKz2Prwib1", travelRadius: "8reFIsueuud0YxaL9OGR",
  appType: "Zhq5XJJP7THvrwg2xOEN", appRef: "Vx4Hd7pyUqLJUzJURxWa", appDate: "KLW5ZkSPzyGcCLo2JNLi",
  lspType: "zYBLh3MGVh7GR8fc6zbF", areas: "ElcQCMCpGlMyC5TYgaTJ", work: "pvXtABW2Ulsq9CbjP8fk", spec: "Rh6ZkgJRP5RfXx5GfNRz",
  memberships: "N0egVdQ1eq7IwPC3nng9", membNo: "1MaUJGTaZfNimRs5S3wl", membExpiry: "AgSfyJsJmltjfT2ZouOT",
  nrcpdExpiry: "tlW3qcmOo2zTYLhQiUO4", insExpiry: "AQEkqYp7ZjkwZWmokm3t", dbsExpiry: "ru7LzCf8FKjfKEf33nVv",
};
// Legal, mental health and social care aren't offered any more (Positive Signs doesn't cover them), so older answers are dropped
const SPEC: Record<string, string> = { "Medical": "medical", "Education": "education", "Employment": "work", "Conference and events": "other" };
const STATUS_TAG: Record<string, string> = { on_hold: "lsp-status-on-hold", rejected: "lsp-status-rejected", approved: "lsp-status-approved" };
const STATUS_WORD: Record<string, string> = { new: "New", on_hold: "On hold", rejected: "Rejected", approved: "Approved" };
const crm = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`CRM ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
};

const day = (v: unknown): string | null => {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : /^\d{10,}$/.test(String(v)) ? Number(v) : NaN;
  const d = isNaN(n) ? new Date(String(v)) : new Date(n);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
};
const arr = (v: unknown): string[] => Array.isArray(v) ? v.map(String) : v ? String(v).split(/[|,]\s*/) : [];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
    const { data: u } = await db.auth.getUser(jwt);
    if (!u?.user) return json({ error: "not signed in" }, 401);
    const { data: me } = await db.from("people").select("roles").eq("auth_user_id", u.user.id).maybeSingle();
    if (!(me?.roles ?? []).some((r: string) => ["admin", "ops"].includes(r))) return json({ error: "staff only" }, 403);
    const asUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: req.headers.get("Authorization")! } } });
    const { data: acc } = await asUser.rpc("my_access");
    if (!acc?.staff) return json({ error: "Finish the authenticator-app step, then try again." }, 403);

    const b = await req.json().catch(() => ({}));
    if (b?.action === "set_status") {
      const id = String(b.contact_id || ""), status = String(b.status || "");
      if (!/^[A-Za-z0-9]{10,40}$/.test(id) || !STATUS_WORD[status]) return json({ error: "bad request" }, 400);
      const c = (await crm("GET", `/contacts/${id}`)).contact;
      if (!c || c.locationId !== LOCATION_ID || !(c.tags ?? []).includes("lsp-applicant")) return json({ error: "Not an application" }, 404);
      const drop = Object.values(STATUS_TAG).filter((t) => t !== STATUS_TAG[status] && (c.tags ?? []).includes(t));
      if (drop.length) await crm("DELETE", `/contacts/${id}/tags`, { tags: drop });
      if (STATUS_TAG[status]) await crm("POST", `/contacts/${id}/tags`, { tags: [STATUS_TAG[status]] });
      const { data: who } = await db.from("people").select("first_name, last_name").eq("auth_user_id", u.user.id).maybeSingle();
      const by = [who?.first_name, who?.last_name].filter(Boolean).join(" ") || u.user.email;
      const note = String(b.note || "").trim().slice(0, 1000);
      await crm("POST", `/contacts/${id}/notes`, { body: `Application ${STATUS_WORD[status].toLowerCase()} by ${by} (Bookings dashboard)${note ? `: ${note}` : ""}` });
      return json({ ok: true, status });
    }

    const res = await fetch(`${API}/contacts/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ locationId: LOCATION_ID, pageLimit: 100, filters: [{ field: "tags", operator: "contains", value: "lsp-applicant" }], sort: [{ field: "dateAdded", direction: "desc" }] }),
    });
    if (!res.ok) return json({ error: `CRM ${res.status}: ${(await res.text()).slice(0, 200)}` }, 502);
    const contacts = (await res.json()).contacts ?? [];

    const { data: people } = await db.from("people").select("email, roles");
    const interpSet = new Set((people ?? []).filter((p) => (p.roles ?? []).includes("interpreter")).map((p) => String(p.email || "").toLowerCase()));

    const out = contacts.filter((c: any) => c.email).map((c: any) => {
      const f: Record<string, unknown> = {};
      for (const x of c.customFields ?? []) f[x.id] = x.value ?? x.field_value;
      const work = arr(f[CF.work]), areas = arr(f[CF.areas]), memb = arr(f[CF.memberships]);
      // "How you would like to work" decides the services. It was optional until Jan 2027, so older
      // applications without an answer fall back to the areas they ticked.
      const services = new Set<string>(), noWork = !work.length;
      if (work.includes("In person") || noWork && areas.includes("Interpreting - Onsite")) services.add("onsite");
      if (work.includes("Remote") || noWork && areas.includes("Interpreting - VRI")) services.add("remote");
      if (work.includes("Instant video calls") || noWork && areas.includes("Interpreting - ODI")) services.add("on_demand");
      const email = String(c.email).toLowerCase();
      const tags: string[] = c.tags ?? [];
      const type = String(f[CF.appType] || "");
      const noteTaker = tags.includes("lsp-app-notetaker") || work.some((w) => /notetaker|note-taker/i.test(w)) || arr(f[CF.lspType]).some((w) => /notetaker|note-taker/i.test(w));
      const csw = tags.includes("lsp-app-csw") || arr(f[CF.lspType]).some((w) => /communication support/i.test(w));
      const interp = tags.includes("lsp-app-interpreter") || /interpreter/i.test(type) || tags.some((t) => ["lsp-rsli", "lsp-tsli", "lsp-deaf-interpreter"].includes(t));
      const professions = [interp && "interpreter", csw && "csw", noteTaker && "note_taker"].filter(Boolean) as string[];
      const level = tags.includes("lsp-tsli") && !tags.includes("lsp-rsli") ? "TSLI" : tags.includes("lsp-rsli") && !tags.includes("lsp-tsli") ? "RSLI" : null;
      // both tags means they applied twice with different answers, so leave it for staff to ask
      const female = tags.includes("lsp-gender-female"), male = tags.includes("lsp-gender-male");
      const gender = female && !male ? "female" : male && !female ? "male" : null;
      const added = interpSet.has(email);
      const status = tags.includes("lsp-status-rejected") ? "rejected" : tags.includes("lsp-status-on-hold") ? "on_hold" : added || tags.includes("lsp-status-approved") ? "approved" : "new";
      return {
        contact_id: c.id, email, first_name: c.firstName || c.firstNameRaw || "", last_name: c.lastName || c.lastNameRaw || "",
        phone: c.phone || "", added: c.dateAdded, tags, status, gender, interpreter_level: level, professions: professions.length ? professions : ["interpreter"],
        app_type: f[CF.appType] || "", app_ref: f[CF.appRef] || "", app_date: day(f[CF.appDate]), works_as: arr(f[CF.lspType]),
        base_postcode: String(f[CF.basePostcode] || c.postalCode || "").toUpperCase(),
        travel_radius: f[CF.travelRadius] != null && f[CF.travelRadius] !== "" ? Number(f[CF.travelRadius]) : null,
        nrcpd_number: String(f[CF.nrcpd] || (memb.includes("NRCPD") ? f[CF.membNo] || "" : "")),
        nrcpd_expiry: day(f[CF.nrcpdExpiry]) || (memb.includes("NRCPD") ? day(f[CF.membExpiry]) : null),
        dbs_expiry: day(f[CF.dbsExpiry]), insurance_expiry: day(f[CF.insExpiry]),
        services: [...services], specialisms: [...new Set(arr(f[CF.spec]).map((s) => SPEC[s]).filter(Boolean))],
        already_added: added,
      };
    });
    return json({ applicants: out });
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
