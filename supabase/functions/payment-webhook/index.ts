// payment-webhook: GHL workflow (trigger "Payment Received" / "Order Submitted") -> Custom Webhook -> here.
// Tops up a PAYG minutes account or starts a Home plan month via public.record_payment (idempotent on payment_id).
// Auth: header x-clickbsl-key must equal the PAYMENT_WEBHOOK_SECRET secret. No secret set = everything refused.
// Body (JSON). Recommended custom body in the GHL webhook action:
//   { "email": "{{contact.email}}", "ghl_contact_id": "{{contact.id}}", "amount": "{{payment.total_amount}}",
//     "payment_id": "{{payment.transaction_id}}", "item": "", "product": "{{payment.line_items}}" }
// "item" can be payg15 | payg60 | payg120 | everyday | freedom | independent. If blank, the product name or the amount is used.
import { createClient } from "npm:@supabase/supabase-js@2.46.1";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

// find a value anywhere in GHL's nested payload
function dig(o: any, keys: string[], depth = 0): any {
  if (!o || typeof o !== "object" || depth > 4) return undefined;
  for (const k of keys) if (o[k] != null && o[k] !== "") return o[k];
  for (const v of Object.values(o)) { const r = dig(v, keys, depth + 1); if (r != null) return r; }
}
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
  const email = String(raw.email || dig(raw, ["email", "contact_email"]) || "").trim();
  const contact = String(raw.ghl_contact_id || dig(raw, ["contact_id", "contactId"]) || "").trim();
  const amountRaw = raw.amount ?? dig(raw, ["total_amount", "amount", "totalAmount", "total"]);
  const amount = amountRaw == null || amountRaw === "" ? null : Number(String(amountRaw).replace(/[^0-9.]/g, ""));
  const payment_id = String(raw.payment_id || dig(raw, ["transaction_id", "transactionId", "charge_id", "order_id", "orderId", "id"]) || "").trim() || null;
  const productText = [raw.item, raw.product, dig(raw, ["product_name", "productName", "name", "line_items", "lineItems"])].filter(Boolean).map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ");
  const item = (raw.item && String(raw.item).trim()) || itemFrom(productText);

  const p: Record<string, unknown> = { source: "ghl", amount, payment_id, item };
  if (email) p.email = email;
  if (contact) p.ghl_contact_id = contact;

  const { data, error } = await db.rpc("record_payment", { p });
  await db.from("payment_events").insert({ source: "ghl", payment_id, email: email || null, item, amount, outcome: error ? "error" : (data?.duplicate ? "duplicate" : "ok"), detail: error ? { error: error.message } : data, raw });
  if (error) return json({ ok: false, error: error.message }, 422);
  return json(data);
});
