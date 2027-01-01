// Keeps interpreter/CSW details in step between the database (people) and the CRM contact.
//   { push: person_id }      database -> CRM (called by a trigger when compliance details or professional type change, or a professional is added)
//   { pull: "all" | person_id }  CRM -> database (every 10 minutes by cron; only when the CRM contact changed more recently)
//   { contact_id }           CRM -> database for one contact (for a CRM "contact changed" webhook)
//   { document_id }          sends an uploaded compliance document to the CRM contact's file field + a note
// Every action reads its data from the database / CRM itself, so callers can't inject values.
// Professional type goes to the CRM as tags: clickbsl-interpreter and/or clickbsl-csw.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const LOCATION_ID = "igY5C7yCUh8I0RGTFMWz";
const API = "https://services.leadconnectorhq.com";
const TOKEN = Deno.env.get("GHL_TOKEN")!;
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// CRM contact custom fields <-> people columns
const MAP: [string, string, "text" | "date" | "int"][] = [
  ["Jqn5D29bKfUNQD0GKafi", "nrcpd_number", "text"],
  ["tlW3qcmOo2zTYLhQiUO4", "nrcpd_expiry", "date"],
  ["ru7LzCf8FKjfKEf33nVv", "dbs_expiry", "date"],
  ["AQEkqYp7ZjkwZWmokm3t", "insurance_expiry", "date"],
  ["qVZLXfZfzTGKz2Prwib1", "base_postcode", "text"],
  ["8reFIsueuud0YxaL9OGR", "travel_radius_miles", "int"],
];
const DOC = {
  nrcpd: { field: "KgHSg3XEiN7P7mULWIiV", label: "NRCPD registration card" },
  dbs: { field: "kEzfXpCiIukooawVXN9Q", label: "DBS certificate" },
  insurance: { field: "4J5PCXBy0eELpoP6IMxd", label: "Professional indemnity insurance certificate" },
  rtw: { field: "8AwvNEpfyX2vuz311vhV", label: "right-to-work document" },             // Passport file field
  rsli: { field: "KgHSg3XEiN7P7mULWIiV", label: "NRCPD badge (now an RSLI)" },       // Membership card file field
} as Record<string, { field: string; label: string }>;
const PROF_TAG: Record<string, string> = { interpreter: "clickbsl-interpreter", csw: "clickbsl-csw" };

async function crm(method: string, path: string, body?: unknown) {
  const res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`CRM ${method} ${path.split("?")[0]} ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}
const norm = (kind: string, v: unknown): string | number | null => {
  if (v == null || v === "") return null;
  if (kind === "date") { const s = String(v); const d = /^\d{10,}$/.test(s) ? new Date(Number(s)) : new Date(s); return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10); }
  if (kind === "int") { const n = Math.round(Number(v)); return isNaN(n) ? null : n; }
  return String(v).trim() || null;
};
const fmt = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

async function log(direction: string, person: string | null, ghl: string | null, ok: boolean, payload: unknown, error: string | null = null) {
  const { error: e } = await db.from("sync_log").insert({ direction, object: "interpreter", platform_id: person, ghl_id: ghl, ok, payload, error });
  if (e) console.error("sync_log", e.message);
}

// find (or create) the CRM contact for a person, and remember its id
async function contactFor(p: any, create: boolean): Promise<string | null> {
  if (p.ghl_contact_id) return p.ghl_contact_id;
  if (!p.email) return null;
  const found = await crm("GET", `/contacts/search/duplicate?locationId=${LOCATION_ID}&email=${encodeURIComponent(p.email)}`).catch(() => ({}));
  let id: string | null = found?.contact?.id ?? null;
  if (!id && create) {
    const r = await crm("POST", "/contacts/upsert", { locationId: LOCATION_ID, country: "GB", email: p.email, firstName: p.first_name || undefined, lastName: p.last_name || undefined, phone: p.phone || undefined, source: "ClickBSL portal" });
    id = r?.contact?.id ?? null;
  }
  if (id) await db.rpc("apply_crm_person", { p_id: p.id, p: { ghl_contact_id: id } });
  return id;
}

async function push(personId: string) {
  const { data: p } = await db.from("people").select("*").eq("id", personId).maybeSingle();
  if (!p || !(p.roles ?? []).includes("interpreter")) return { skipped: "not an interpreter" };
  const cid = await contactFor(p, true);
  if (!cid) return { skipped: "no email" };
  const customFields = MAP.filter(([, col]) => p[col] != null && p[col] !== "").map(([id, col]) => ({ id, field_value: p[col] }));
  await crm("PUT", `/contacts/${cid}`, { customFields }); // never send tags on PUT: it replaces them all
  const profs: string[] = (p.professions ?? []).length ? p.professions : ["interpreter"];
  const add = profs.map((x) => PROF_TAG[x]).filter(Boolean);
  const remove = Object.entries(PROF_TAG).filter(([k]) => !profs.includes(k)).map(([, t]) => t);
  await crm("POST", `/contacts/${cid}/tags`, { tags: add });
  if (remove.length) await crm("DELETE", `/contacts/${cid}/tags`, { tags: remove }).catch((e) => console.error("tag remove", String(e)));
  await log("to_ghl", personId, cid, true, { fields: customFields.length, professions: profs });
  return { pushed: true };
}

async function pullOne(p: any, contact?: any) {
  const cid = contact?.id ?? await contactFor(p, false);
  if (!cid) return { skipped: "no CRM contact" };
  const c = contact ?? (await crm("GET", `/contacts/${cid}`)).contact;
  if (!c) return { skipped: "contact missing" };
  // only take CRM values when the contact was changed after our record
  const ours = p.compliance_changed_at || p.created_at;
  if (c.dateUpdated && ours && new Date(c.dateUpdated) <= new Date(ours)) return { skipped: "database is newer" };
  const f: Record<string, unknown> = {};
  for (const x of c.customFields ?? []) f[x.id] = x.value ?? x.field_value;
  const patch: Record<string, unknown> = {};
  for (const [id, col, kind] of MAP) {
    const v = norm(kind, f[id]);
    if (v != null && v !== norm(kind, p[col])) patch[col] = v; // blanks in the CRM never wipe our data
  }
  if (!Object.keys(patch).length) return { unchanged: true };
  const { error } = await db.rpc("apply_crm_person", { p_id: p.id, p: patch });
  if (error) throw error;
  await log("from_ghl", p.id, cid, true, patch);
  return { updated: patch };
}

async function sendDocument(docId: string) {
  const { data: d } = await db.from("compliance_documents").select("*, person:people!compliance_documents_person_id_fkey(*)").eq("id", docId).maybeSingle();
  if (!d) return { skipped: "no document" };
  const cid = await contactFor(d.person, true);
  if (!cid) return { skipped: "no CRM contact" };
  const kind = DOC[d.kind];
  let fileOk = false;
  const { data: blob } = await db.storage.from("compliance").download(d.file_path);
  if (blob) {
    const up = new FormData();
    up.append(`${kind.field}_${crypto.randomUUID()}`, new File([blob], d.file_name || d.file_path.split("/").pop(), { type: blob.type || "application/octet-stream" }));
    const res = await fetch(`${API}/forms/upload-custom-files?contactId=${cid}&locationId=${LOCATION_ID}`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, Version: "2021-07-28", Accept: "application/json" }, body: up });
    fileOk = res.ok;
    if (!res.ok) console.error("file upload", res.status, (await res.text()).slice(0, 300));
  }
  const { data: link } = await db.storage.from("compliance").createSignedUrl(d.file_path, 60 * 60 * 24 * 30);
  await crm("POST", `/contacts/${cid}/notes`, { body: `New ${kind.label} uploaded in the interpreter portal.\nExpiry: ${fmt(d.expiry)}${d.number ? `\nNumber: ${d.number}` : ""}\nWaiting for a check in the Bookings portal (Documents to check). The dates change once it's accepted.${link?.signedUrl ? `\n\nFile (link valid 30 days): ${link.signedUrl}` : ""}` });
  await db.from("compliance_documents").update({ crm_status: fileOk ? "sent" : "note only" }).eq("id", docId);
  await log("to_ghl", d.person_id, cid, true, { document: docId, kind: d.kind, file: fileOk });
  return { sent: true, file: fileOk };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  // only the system's own calls carry this key (private.call_fn adds it); anyone else is refused
  const { data: keyOk } = await db.rpc("job_key_ok", { p_key: req.headers.get("x-job-key") ?? "" });
  if (keyOk !== true) return json({ error: "not allowed" }, 403);
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* empty */ }
  try {
    if (body.push) return json(await push(String(body.push)));
    if (body.document_id) return json(await sendDocument(String(body.document_id)));
    if (body.contact_id) {
      const c = (await crm("GET", `/contacts/${encodeURIComponent(body.contact_id)}`)).contact;
      const { data: p } = await db.from("people").select("*").or(`ghl_contact_id.eq.${c.id},email.ilike.${(c.email || "-").replace(/[,()]/g, "")}`).limit(1).maybeSingle();
      if (!p || !(p.roles ?? []).includes("interpreter")) return json({ skipped: "not an interpreter" });
      const r: any = await pullOne(p, c);
      return json({ updated: !!r.updated });
    }
    if (body.pull) {
      let qy = db.from("people").select("*").contains("roles", ["interpreter"]);
      if (body.pull !== "all") qy = qy.eq("id", String(body.pull));
      const { data: people } = await qy;
      const out = { checked: 0, updated: 0, errors: 0 };
      for (const p of people ?? []) {
        out.checked++;
        try { const r: any = await pullOne(p); if (r.updated) out.updated++; }
        catch (e) { out.errors++; await log("from_ghl", p.id, p.ghl_contact_id, false, null, String((e as Error).message)); }
      }
      return json(out);
    }
    return json({ error: "nothing to do" }, 400);
  } catch (e) {
    await log(body.pull || body.contact_id ? "from_ghl" : "to_ghl", null, body.contact_id || null, false, body, String((e as Error).message || e));
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
