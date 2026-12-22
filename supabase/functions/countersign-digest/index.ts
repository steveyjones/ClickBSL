// countersign-digest: daily (12:00 UK) email to George and Sally listing the client agreements that clients have signed
// and that still need their countersignature. Approved by Steve 14 Dec 2026. Each (document, signer) is emailed once;
// public.countersign_notices records what was sent. Body {dry:true} previews without sending or recording.
import { createClient } from "npm:@supabase/supabase-js@2";

const LOC = "igY5C7yCUh8I0RGTFMWz";
const API = "https://services.leadconnectorhq.com";
const SINCE = "2026-12-14T19:00:00Z"; // real packs only (test packs were earlier)
const GEORGE_USER = "f8C4pkdgEZ4yxAgpa4AY";
const GEORGE_CONTACT = "doBdKpjSnN7BqCbnBgEg";
const SALLY_CONTACT = "mN8HWtsNSieP98LNDvxO";
const LINK = "https://pages.clickbsl.com/documents/v1/";
const TITLES: Record<string, string> = { A: "Contract Transfer", B: "Access to Work Service Agreement", C: "Service Agreement" };
const PAGE = 20; // the CRM allows at most 21 per page
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function crm(method: string, path: string, body?: unknown, version = "2021-07-28") {
  const res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: version, Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`CRM ${method} ${path.split("?")[0]} ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const plural = (n: number) => `${n} client${n === 1 ? "" : "s"} signed`;

// Only our own database jobs may run this: private.call_fn sends the key. Anyone can hold the site's public key, so that isn't enough.
async function fromOurDatabase(req: Request): Promise<boolean> {
  const { data, error } = await db.rpc("job_key_ok", { p_key: req.headers.get("x-job-key") ?? "" });
  return !error && data === true;
}

async function handle(req: Request) {
  if (!(await fromOurDatabase(req))) return new Response(JSON.stringify({ error: "not allowed" }), { status: 403, headers: { "Content-Type": "application/json" } });
  let dry = false;
  try { dry = !!(await req.json())?.dry; } catch { /* no body */ }
  const docs: any[] = [];
  for (let skip = 0; skip < 4000; skip += PAGE) {
    const r = await crm("GET", `/proposals/document?locationId=${LOC}&limit=${PAGE}&skip=${skip}`);
    const b = r.documents ?? [];
    docs.push(...b);
    if (b.length < PAGE) break;
  }
  const { data: done } = await db.from("countersign_notices").select("document_id, signer");
  const sentKey = new Set((done ?? []).map((d: any) => `${d.document_id}|${d.signer}`));
  type Item = { doc: string; client: string; letter: string; label: string; url: string };
  const george: Item[] = [], sally: Item[] = [];
  const signedByClient: string[] = [];
  let realDocs = 0;
  for (const d of docs) {
    const m = /^ClickBSL ([ABC]) - /.exec(d.name ?? "");
    if (!m || d.deleted || !d.createdAt || d.createdAt < SINCE) continue;
    const recips: any[] = d.recipients ?? [];
    const client = recips.find((r) => r.entityName === "contacts" && r.id !== SALLY_CONTACT && r.role === "signer");
    if (!client) continue;
    const name = (client.contactName || `${client.firstName ?? ""} ${client.lastName ?? ""}`).trim();
    if (/test/i.test(name)) continue;
    realDocs++;
    if (!client.hasCompleted) continue;
    const letter = m[1];
    signedByClient.push(`${name} ${letter}`);
    const label = `${name}: Agreement ${letter}, ${TITLES[letter]}`;
    const linkFor = (id: string) => (d.links ?? []).find((l: any) => l.recipientId === id)?.referenceId;
    const g = recips.find((r) => r.id === GEORGE_USER);
    if (g && !g.hasCompleted && !sentKey.has(`${d._id}|george`) && linkFor(GEORGE_USER)) george.push({ doc: d._id, client: name, letter, label, url: LINK + linkFor(GEORGE_USER) });
    const s = recips.find((r) => r.id === SALLY_CONTACT);
    if (s && !s.hasCompleted && !sentKey.has(`${d._id}|sally`) && linkFor(SALLY_CONTACT)) sally.push({ doc: d._id, client: name, letter, label, url: LINK + linkFor(SALLY_CONTACT) });
  }
  const sortFn = (a: Item, b: Item) => a.client.localeCompare(b.client) || a.letter.localeCompare(b.letter);
  george.sort(sortFn); sally.sort(sortFn);
  const li = (i: Item) => `<li><a href="${i.url}">${esc(i.label)}</a></li>`;

  const emails: any[] = [];
  if (george.length) {
    const clients = [...new Set(george.map((i) => i.client))];
    const blocks = clients.map((c) => `<p><strong>${esc(c)}</strong></p><ul>${george.filter((i) => i.client === c).map(li).join("")}</ul>`).join("");
    emails.push({ who: "george", contactId: GEORGE_CONTACT, items: george, subject: `Agreements to countersign: ${plural(clients.length)}`,
      html: `<div style="font-family: Roboto, Arial; font-size: 14px;"><p>Hi George,</p><p>These clients have signed their ClickBSL agreements. Please open each link and sign at the bottom.</p>${blocks}<p>Thank you,<br>ClickBSL</p></div>` });
  }
  if (sally.length) {
    const n = new Set(sally.map((i) => i.client)).size;
    emails.push({ who: "sally", contactId: SALLY_CONTACT, items: sally, subject: `Contract Transfer to countersign: ${plural(n)}`,
      html: `<div style="font-family: Roboto, Arial; font-size: 14px;"><p>Hi Sally,</p><p>These clients have signed their Contract Transfer agreement (Agreement A). Please open each link and sign at the bottom.</p><ul>${sally.map(li).join("")}</ul><p>Thank you,<br>ClickBSL</p></div>` });
  }

  const results: any[] = [];
  for (const e of emails) {
    if (dry) { results.push({ who: e.who, subject: e.subject, count: e.items.length, html: e.html }); continue; }
    try {
      const r = await crm("POST", "/conversations/messages", { type: "Email", contactId: e.contactId, subject: e.subject, html: e.html }, "2021-04-15");
      await db.from("countersign_notices").insert(e.items.map((i: Item) => ({ document_id: i.doc, signer: e.who, client_name: i.client, agreement: i.letter })));
      results.push({ who: e.who, subject: e.subject, count: e.items.length, messageId: r.messageId });
    } catch (err) { results.push({ who: e.who, error: String(err) }); }
  }
  if (!dry && results.length) await db.from("sync_log").insert({ direction: "to_ghl", object: "countersign_digest", ok: !results.some((r) => r.error), error: results.filter((r) => r.error).map((r) => r.error).join("; ").slice(0, 2000) || null, payload: { results: results.map(({ html, ...r }) => r) } });
  return new Response(JSON.stringify({ dry, documents: docs.length, realDocs, signedByClient, results }), { headers: { "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  try { return await handle(req); }
  catch (e) { return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: { "Content-Type": "application/json" } }); }
});
