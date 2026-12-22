// crm-proposals: links open ClickBSL proposals (public.proposals) to their CRM document (Documents & Contracts) and,
// once the client has signed or accepted it, books the sessions (rpc proposal_crm_update → private.proposal_book).
// Runs from cron every 5 minutes while proposals are open. Body {dry:true} reports what it would do without saving.
// Body {peek:true} lists the CRM document templates and the latest documents (names and status only).
//
// Matching: a proposal is linked to the document staff pasted (its id, or the referenceId at the end of its signing
// link). If nothing was pasted, it is linked to the newest document, made since the proposal, whose signer is the
// proposal's client (CRM contact id, or the same email), and that isn't one of the transfer agreements (ClickBSL A/B/C).
// Accepted = the document's status is completed or accepted, or the client has signed it (George's countersignature
// isn't waited for). Expired = the CRM marks the document expired.
import { createClient } from "npm:@supabase/supabase-js@2";

const LOC = "igY5C7yCUh8I0RGTFMWz";
const API = "https://services.leadconnectorhq.com";
const PAGE = 20; // the CRM allows at most 21 per page
const TRANSFER = /^ClickBSL [ABC] - /;
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function crm(path: string) {
  const res = await fetch(API + path, { headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`CRM GET ${path.split("?")[0]} ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function listDocs(since?: string) {
  const out: any[] = [];
  const range = since ? `&dateFrom=${encodeURIComponent(since)}&dateTo=${encodeURIComponent(new Date(Date.now() + 864e5).toISOString())}` : "";
  for (let skip = 0; skip < 4000; skip += PAGE) {
    const r = await crm(`/proposals/document?locationId=${LOC}&limit=${PAGE}&skip=${skip}${range}`);
    const b = r.documents ?? [];
    out.push(...b);
    if (b.length < PAGE) break;
  }
  return out.filter((d) => !d.deleted);
}

const signerOf = (d: any) => (d.recipients ?? []).find((r: any) => r.entityName === "contacts" && r.role === "signer");
const lc = (s?: string | null) => (s ?? "").trim().toLowerCase();

// Only our own database jobs may run this: private.call_fn sends the key. Anyone can hold the site's public key, so that isn't enough.
async function fromOurDatabase(req: Request): Promise<boolean> {
  const { data, error } = await db.rpc("job_key_ok", { p_key: req.headers.get("x-job-key") ?? "" });
  return !error && data === true;
}

async function handle(req: Request) {
  if (!(await fromOurDatabase(req))) return new Response(JSON.stringify({ error: "not allowed" }), { status: 403, headers: { "Content-Type": "application/json" } });
  let body: any = {};
  try { body = await req.json(); } catch { /* cron sends {} */ }

  if (body.peek) {
    const t = await crm(`/proposals/templates?locationId=${LOC}&limit=50`).catch((e) => ({ error: String(e) }));
    const docs = await listDocs();
    return json({
      templates: (t.data ?? t.templates ?? []).map((x: any) => ({ id: x._id ?? x.id, name: x.name, type: x.type })) ?? t,
      documents: docs.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? "")).slice(0, 40)
        .map((d) => ({ id: d._id, name: d.name, status: d.status, createdAt: d.createdAt, client: signerOf(d)?.contactName, signed: !!signerOf(d)?.hasCompleted })),
    });
  }

  const { data: open, error } = await db.from("proposals").select("*").in("status", ["draft", "sent"]).order("created_at");
  if (error) throw error;
  if (!open?.length) return json({ open: 0 });

  const oldest = new Date(new Date(open[0].created_at).getTime() - 2 * 864e5).toISOString();
  const docs = await listDocs(oldest);
  const taken = new Set(open.map((p: any) => p.crm_document_id).filter(Boolean));
  const results: any[] = [];

  for (const p of open) {
    let d: any = null;
    if (p.crm_document_id) d = docs.find((x) => x._id === p.crm_document_id);
    if (!d && p.crm_document_ref) d = docs.find((x) => x._id === p.crm_document_ref || (x.links ?? []).some((l: any) => l.referenceId === p.crm_document_ref));
    if (!d && !p.crm_document_ref) {
      const since = new Date(new Date(p.created_at).getTime() - 864e5).toISOString();
      d = docs
        .filter((x) => !TRANSFER.test(x.name ?? "") && !taken.has(x._id) && (x.createdAt ?? "") >= since)
        .filter((x) => { const s = signerOf(x); return s && ((p.crm_contact_id && s.id === p.crm_contact_id) || (p.client_email && lc(s.email) === lc(p.client_email))); })
        .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0] ?? null;
      if (d) taken.add(d._id);
    }
    if (!d) { results.push({ ref: p.reference, found: false }); continue; }

    const s = signerOf(d);
    const accepted = ["completed", "accepted"].includes(d.status) || !!s?.hasCompleted;
    const update = { id: p.id, crm_document_id: d._id, crm_document_name: d.name, crm_status: s?.hasCompleted && !["completed", "accepted"].includes(d.status) ? "signed by client" : d.status,
      crm_contact_id: s?.id ?? null, accepted, expired: !accepted && !!d.isExpired };
    if (body.dry) { results.push({ ref: p.reference, ...update }); continue; }
    const { data: r, error: e } = await db.rpc("proposal_crm_update", { p: update });
    results.push({ ref: p.reference, doc: d.name, status: update.crm_status, accepted, result: r?.status ?? null, error: e?.message ?? r?.error ?? null });
  }

  const changed = results.filter((r) => r.accepted || r.error || r.result === "expired");
  if (!body.dry && changed.length) {
    await db.from("sync_log").insert({ direction: "from_ghl", object: "proposals", ok: !changed.some((r) => r.error || r.result === "failed"),
      error: changed.filter((r) => r.error).map((r) => `${r.ref}: ${r.error}`).join("; ").slice(0, 2000) || null, payload: { results: changed } });
  }
  return json({ dry: !!body.dry, open: open.length, documents: docs.length, results });
}

const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "Content-Type": "application/json" } });
Deno.serve(async (req) => {
  try { return await handle(req); }
  catch (e) { return json({ error: String(e) }, 500); }
});
