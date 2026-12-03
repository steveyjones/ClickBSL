// Staff only: lists interpreter / CSW applicants from the CRM (tag lsp-applicant) with their application
// details mapped to the fields of the ops "Add interpreter" form, so staff don't retype them.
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
const SPEC: Record<string, string> = { "Medical": "medical", "Mental health": "medical", "Legal": "legal", "Education": "education", "Employment": "work", "Social care": "social_care", "Conference and events": "other" };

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

    const res = await fetch(`${API}/contacts/search`, {
      method: "POST",
      headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ locationId: LOCATION_ID, pageLimit: 100, filters: [{ field: "tags", operator: "contains", value: "lsp-applicant" }], sort: [{ field: "dateAdded", direction: "desc" }] }),
    });
    if (!res.ok) return json({ error: `CRM ${res.status}: ${(await res.text()).slice(0, 200)}` }, 502);
    const contacts = (await res.json()).contacts ?? [];

    const { data: people } = await db.from("people").select("email, roles");
    const interp = new Set((people ?? []).filter((p) => (p.roles ?? []).includes("interpreter")).map((p) => String(p.email || "").toLowerCase()));

    const out = contacts.filter((c: any) => c.email).map((c: any) => {
      const f: Record<string, unknown> = {};
      for (const x of c.customFields ?? []) f[x.id] = x.value ?? x.field_value;
      const work = arr(f[CF.work]), areas = arr(f[CF.areas]), memb = arr(f[CF.memberships]);
      const services = new Set<string>();
      if (work.includes("In person") || areas.includes("Interpreting - Onsite")) services.add("onsite");
      if (work.includes("Remote") || areas.includes("Interpreting - VRI")) services.add("remote");
      if (work.includes("Instant video calls") || areas.includes("Interpreting - ODI")) services.add("on_demand");
      const email = String(c.email).toLowerCase();
      return {
        contact_id: c.id, email, first_name: c.firstName || c.firstNameRaw || "", last_name: c.lastName || c.lastNameRaw || "",
        phone: c.phone || "", added: c.dateAdded, tags: c.tags ?? [],
        app_type: f[CF.appType] || "", app_ref: f[CF.appRef] || "", app_date: day(f[CF.appDate]), works_as: arr(f[CF.lspType]),
        base_postcode: String(f[CF.basePostcode] || c.postalCode || "").toUpperCase(),
        travel_radius: f[CF.travelRadius] != null && f[CF.travelRadius] !== "" ? Number(f[CF.travelRadius]) : null,
        nrcpd_number: String(f[CF.nrcpd] || (memb.includes("NRCPD") ? f[CF.membNo] || "" : "")),
        nrcpd_expiry: day(f[CF.nrcpdExpiry]) || (memb.includes("NRCPD") ? day(f[CF.membExpiry]) : null),
        dbs_expiry: day(f[CF.dbsExpiry]), insurance_expiry: day(f[CF.insExpiry]),
        services: [...services], specialisms: [...new Set(arr(f[CF.spec]).map((s) => SPEC[s]).filter(Boolean))],
        already_added: interp.has(email),
      };
    });
    return json({ applicants: out });
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
