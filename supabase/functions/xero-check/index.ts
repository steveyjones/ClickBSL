// Compares every invoice in the Finance dashboard with Xero each morning and emails finance any differences. It only ever reads Xero.
//   POST { action: "check" }             (cron, x-job-key) compare; emails only if something differs or Xero can't be read
//   GET  ?connect=<one-time code>        sends the person to Xero to approve the read-only connection
//   GET  ?code=...&state=...             Xero sends them back here; stores the connection and runs a first check (no email)
// Secrets: XERO_CLIENT_ID, XERO_CLIENT_SECRET. The connection is in public.xero_connection (service role only).
import { createClient } from "npm:@supabase/supabase-js@2";
import { compare } from "./compare.ts";

const LOC = "igY5C7yCUh8I0RGTFMWz", GHL = "https://services.leadconnectorhq.com";
const URL_ = Deno.env.get("SUPABASE_URL")!;
const SELF = `${URL_}/functions/v1/xero-check`;
const SCOPE = "offline_access accounting.invoices.read";
const db = createClient(URL_, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
const page = (t: string, s = 200) => new Response(t, { status: s, headers: { "Content-Type": "text/plain; charset=utf-8" } });
const esc = (x: unknown) => String(x ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

async function save(patch: Record<string, unknown>) {
  const { error } = await db.from("xero_connection").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", 1);
  if (error) throw new Error("Couldn't save the Xero connection: " + error.message);
}
async function conn() {
  const { data, error } = await db.from("xero_connection").select("*").eq("id", 1).single();
  if (error) throw error;
  return data;
}
// Xero gives a new refresh token every time, so it is saved before anything else happens
async function token(body: Record<string, string>) {
  const id = Deno.env.get("XERO_CLIENT_ID"), secret = Deno.env.get("XERO_CLIENT_SECRET");
  if (!id || !secret) throw new Error("The Xero app's ID and secret aren't saved yet");
  const r = await fetch("https://identity.xero.com/connect/token", { method: "POST", headers: { Authorization: "Basic " + btoa(`${id}:${secret}`), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || !t.access_token) throw new Error(`Xero sign-in failed (${r.status} ${t.error ?? ""})`);
  await save({ refresh_token: t.refresh_token });
  return t.access_token as string;
}
async function xero(access: string, path: string, tenant?: string) {
  const r = await fetch("https://api.xero.com" + path, { headers: { Authorization: `Bearer ${access}`, Accept: "application/json", ...(tenant ? { "Xero-Tenant-Id": tenant } : {}) } });
  if (!r.ok) throw new Error(`Xero ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function run(access: string, tenant: string) {
  const theirs: any[] = [];
  for (let n = 1; n <= 50; n++) {
    const q = new URLSearchParams({ where: 'Type=="ACCREC"', Statuses: "DRAFT,SUBMITTED,AUTHORISED,PAID,VOIDED", page: String(n), pageSize: "100" });
    const got = (await xero(access, `/api.xro/2.0/Invoices?${q}`, tenant)).Invoices ?? [];
    theirs.push(...got);
    if (got.length < 100) break;
    if (n === 50) throw new Error("More than 5,000 invoices in Xero: the check needs changing");
  }
  const ours: any[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("invoices").select("invoice_number, status, total, amount_paid, crm_invoice_id").not("crm_invoice_id", "is", null).order("id").range(from, from + 999);
    if (error) throw error;
    ours.push(...data);
    if (data.length < 1000) break;
  }
  const differences = compare(ours, theirs);
  const result = { ours: ours.filter((o) => !["draft", "void"].includes(o.status)).length, xero: theirs.length, differences };
  await save({ last_checked_at: new Date().toISOString(), last_result: result });
  return result;
}

async function ghl(method: string, path: string, body?: unknown) {
  const r = await fetch(GHL + path, { method, headers: { Authorization: `Bearer ${Deno.env.get("GHL_TOKEN")}`, Version: "2021-07-28", Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`CRM ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function email(subject: string, html: string) {
  const { data } = await db.from("app_settings").select("value").eq("key", "finance").maybeSingle();
  const sent: string[] = [];
  for (const to of (data?.value?.notify_emails ?? []) as string[]) {
    try {
      const id = (await ghl("GET", `/contacts/search/duplicate?locationId=${LOC}&email=${encodeURIComponent(to)}`).catch(() => null))?.contact?.id
        ?? (await ghl("POST", "/contacts/upsert", { locationId: LOC, email: to, source: "ClickBSL finance notifications" }))?.contact?.id;
      if (!id) continue;
      await ghl("POST", "/conversations/messages", { type: "Email", contactId: id, subject, html });
      sent.push(to);
    } catch (e) { console.error("notify", (e as Error).message); }
  }
  return sent;
}

async function check() {
  const c = await conn();
  if (!c.tenant_id) return { skipped: "Xero isn't connected yet" };
  try {
    const r = await run(await token({ grant_type: "refresh_token", refresh_token: c.refresh_token }), c.tenant_id);
    if (!r.differences.length) return r;
    const n = r.differences.length, shown = r.differences.slice(0, 50);
    const notified = await email(`ClickBSL: ${n} invoice${n === 1 ? " doesn't" : "s don't"} match Xero`,
      `<p>Hi,</p><p>This morning's check compared the Finance dashboard with Xero and found:</p><ul>${shown.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>${n > shown.length ? `<p>And ${n - shown.length} more.</p>` : ""}<p>The dashboard is the master, so Xero is usually the one to put right. Nothing has been changed. This email only comes when something differs.</p><p>— ClickBSL</p>`);
    return { ...r, notified: notified.length };
  } catch (e) {
    const m = (e as Error).message;
    await save({ last_result: { error: m } }).catch(() => {});
    const notified = await email("ClickBSL: couldn't check invoices against Xero", `<p>Hi,</p><p>This morning's invoice check couldn't read Xero, so nothing was compared. If this comes again tomorrow, the Xero connection needs approving again.</p><p>${esc(m)}</p><p>— ClickBSL</p>`);
    return { error: m, notified: notified.length };
  }
}

Deno.serve(async (req) => {
  const u = new URL(req.url);
  try {
    if (req.method === "GET") {
      const c = await conn(), given = u.searchParams.get("connect") ?? u.searchParams.get("state");
      if (!given || !c.state || given !== c.state || new Date(c.state_expires_at) < new Date()) return page("This link has expired or was already used. Ask for a new one.", 403);
      if (u.searchParams.has("connect")) {
        const id = Deno.env.get("XERO_CLIENT_ID");
        if (!id || !Deno.env.get("XERO_CLIENT_SECRET")) return page("Almost there: the Xero app's ID and secret aren't saved yet. Save them, then open this link again.", 409);
        const state = crypto.randomUUID() + crypto.randomUUID();
        await save({ state, state_expires_at: later(15 * 60e3) });
        return Response.redirect("https://login.xero.com/identity/connect/authorize?" + new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: SELF, scope: SCOPE, state }), 302);
      }
      await save({ state: null, state_expires_at: null });
      if (!u.searchParams.get("code")) return page("Xero wasn't connected. Nothing has changed.", 400);
      const access = await token({ grant_type: "authorization_code", code: u.searchParams.get("code")!, redirect_uri: SELF });
      const orgs = (await xero(access, "/connections")) as any[];
      const org = orgs.find((o) => /click\s*bsl/i.test(o.tenantName));
      if (!org) { await save({ refresh_token: null, tenant_id: null }); return page("Connected, but not to ClickBSL. Ask for a new link and choose the ClickBSL organisation.", 400); }
      await save({ tenant_id: org.tenantId, tenant_name: org.tenantName, connected_at: new Date().toISOString() });
      const r = await run(access, org.tenantId);
      return page(`Xero is connected (${org.tenantName}, read only). You can close this tab.\n\nFirst check: ${r.ours} dashboard invoices compared, ${r.differences.length} difference${r.differences.length === 1 ? "" : "s"}.`);
    }
    const { data: ok } = await db.rpc("job_key_ok", { p_key: req.headers.get("x-job-key") ?? "" });
    if (ok !== true) return json({ error: "Not allowed" }, 403);
    const b = await req.json().catch(() => ({}));
    if (b.action === "check") return json(await check());
    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    console.error((e as Error).message);
    return req.method === "GET" ? page("Something went wrong connecting to Xero: " + (e as Error).message, 500) : json({ error: (e as Error).message }, 500);
  }
});
