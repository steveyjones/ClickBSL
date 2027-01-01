// crm-funding-pull: CRM -> database for the hand-entered award fields on the CRM funding record (AtW Award folder and the
// editable fields in Funding Account Info). Run by cron every 2 minutes. Only records last changed by a person in the CRM
// (not by this integration) and changed since the last pull are applied; public.apply_crm_funding does the update.
// Calculated figures (used, remaining, reserved, minutes, status) are never read back. Nothing is sent to anyone.
import { createClient } from "npm:@supabase/supabase-js@2";

const LOC = "igY5C7yCUh8I0RGTFMWz";
const API = "https://services.leadconnectorhq.com";
const KEY = "custom_objects.funding_accounts";
// the ClickBSL private integration (GHL_TOKEN): records it last wrote are our own pushes, not edits by finance
const OWN_INTEGRATION = "6b0f16164fa7dc47dc6dcb68";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const EDITABLE: Record<string, "text" | "money" | "date" | "number" | "email"> = {
  atw_reference: "text", start_date: "date", end_date: "date", award_amount: "money", hourly_rate: "money", out_of_hours_rate: "money",
  invoice_email: "email", po_number: "text", notes: "text", manager_name: "text", manager_email: "email",
  opening_used: "money", payer_organisation: "text", award_letter_date: "date", hours_allowed: "number",
  hours_allowed_period: "text", atw_adviser_name: "text", atw_adviser_email: "email",
};

async function crm(method: string, path: string, body?: unknown) {
  const res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`CRM ${method} ${path.split("?")[0]} ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

function value(kind: string, v: any): string | number | null {
  if (v == null || v === "") return null;
  if (kind === "money") { const n = Number(typeof v === "object" ? v.value : v); return Number.isFinite(n) ? n : null; }
  if (kind === "number") { const n = Number(v); return Number.isFinite(n) ? n : null; }
  if (kind === "date") return String(v).slice(0, 10);
  return String(v).trim();
}

Deno.serve(async (req) => {
  // only the system's own calls carry this key (private.call_fn adds it); anyone else is refused
  const { data: keyOk } = await db.rpc("job_key_ok", { p_key: req.headers.get("x-job-key") ?? "" });
  if (keyOk !== true) return new Response(JSON.stringify({ error: "not allowed" }), { status: 403, headers: { "Content-Type": "application/json" } });
  const records: any[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await crm("POST", `/objects/${KEY}/records/search`, { locationId: LOC, page, pageLimit: 100, query: "" });
    const batch = r.records ?? [];
    records.push(...batch);
    if (batch.length < 100) break;
  }
  const { data: rows } = await db.from("funding_accounts").select("id, ghl_record_id, crm_pulled_at").not("ghl_record_id", "is", null);
  const byCrm = new Map((rows ?? []).map((f: any) => [f.ghl_record_id, f]));
  let applied = 0; const errors: string[] = [];
  for (const rec of records) {
    const f: any = byCrm.get(rec.id);
    if (!f) continue;
    if (rec.lastUpdatedBy?.sourceId === OWN_INTEGRATION) continue; // our own push from ghl-sync
    const updated = rec.updatedAt;
    if (!updated || (f.crm_pulled_at && new Date(updated) <= new Date(f.crm_pulled_at))) continue;
    const p: Record<string, unknown> = {};
    for (const [k, kind] of Object.entries(EDITABLE)) if (rec.properties && k in rec.properties) p[k] = value(kind, rec.properties[k]);
    const { data, error } = await db.rpc("apply_crm_funding", { p_id: f.id, p, p_crm_updated: updated });
    if (error) errors.push(`${rec.id}: ${error.message}`); else if (data) applied++;
  }
  if (applied || errors.length) await db.from("sync_log").insert({ direction: "from_ghl", object: "funding_accounts", ok: !errors.length, error: errors.join("; ").slice(0, 2000) || null, payload: { applied, checked: records.length } });
  return new Response(JSON.stringify({ checked: records.length, applied, errors }), { headers: { "Content-Type": "application/json" } });
});
