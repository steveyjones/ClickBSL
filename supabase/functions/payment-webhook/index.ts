// payment-webhook: GHL workflow "ClickBSL P1 - Payment received" (standard Webhook action) -> here.
// Tops up a PAYG minutes account or starts a Home plan month via public.record_payment (idempotent on payment_id).
// Auth: header x-clickbsl-key must equal the PAYMENT_WEBHOOK_SECRET secret. No secret set = everything refused.
// GHL sends its standard payload (payment.transaction_id, payment.total_amount, payment.line_items, contact_id, email)
// plus customData {payment_id, amount, email}. Optional customData.item: payg15 | payg60 | payg120 | everyday | freedom | independent.
// If item is blank, the product title or the amount is used.
import { createClient } from "npm:@supabase/supabase-js@2.46.1";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

function itemFrom(text: string): string | null {
  const t = text.toLowerCase();
  if (/independent/.test(t)) return "independent";
  if (/freedom/.test(t)) return "freedom";
  if (/everyday/.test(t)) return "everyday";
  const m = t.match(/(15|60|120)\s*(min|minute)/); if (m) return "payg" + m[1];
  return null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const secret = Deno.env.get("PAYMENT_WEBHOOK_SECRET");
  const key = req.headers.get("x-clickbsl-key") || new URL(req.url).searchParams.get("key");
  if (!secret || key !== secret) return json({ error: "unauthorised" }, 401);

  let raw: any = {};
  try { raw = await req.json(); } catch { return json({ error: "JSON body expected" }, 400); }
  // GHL standard webhook: custom data arrives under customData; the payment itself under payment
  const cd = raw.customData || {}, pay = raw.payment || {};
  const email = String(cd.email || raw.email || pay.customer?.email || "").trim();
  const contact = String(cd.ghl_contact_id || raw.ghl_contact_id || raw.contact_id || pay.customer?.id || "").trim();
  const amountRaw = cd.amount ?? raw.amount ?? pay.total_amount ?? pay.invoice?.amount_paid;
  const amount = amountRaw == null || amountRaw === "" ? null : Number(String(amountRaw).replace(/[^0-9.]/g, ""));
  const payment_id = String(cd.payment_id || raw.payment_id || pay.transaction_id || pay.charge_id || pay.order_id || "").trim() || null;
  const productText = [cd.item, raw.item, cd.product, raw.product, ...(pay.line_items || []).map((l: any) => l.title || l.name)].filter(Boolean).map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ");
  const item = String(cd.item || raw.item || "").trim() || itemFrom(productText);

  const p: Record<string, unknown> = { source: "ghl", amount, payment_id, item };
  if (email) p.email = email;
  if (contact) p.ghl_contact_id = contact;

  const { data, error } = await db.rpc("record_payment", { p });
  await db.from("payment_events").insert({ source: "ghl", payment_id, email: email || null, item, amount, outcome: error ? "error" : (data?.duplicate ? "duplicate" : "ok"), detail: error ? { error: error.message } : data, raw });
  if (error) return json({ ok: false, error: error.message }, 422);
  return json(data);
});
