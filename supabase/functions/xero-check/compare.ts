// Pure comparison, so it can be tested without Xero. The Finance dashboard is the master; Xero is the copy.
export type Ours = { invoice_number: string | null; status: string; total: number | string; amount_paid: number | string | null; crm_invoice_id: string | null };
export type Xero = { InvoiceNumber?: string; Status: string; Total: number; AmountPaid?: number; AmountCredited?: number };

const key = (n: string | null | undefined) => String(n ?? "").trim().toUpperCase().replace(/^INV-/, "");
const gbp = (n: number) => `£${n.toFixed(2)}`;
const same = (a: number, b: number) => Math.abs(a - b) < 0.005;
const LIVE = ["DRAFT", "SUBMITTED", "AUTHORISED", "PAID"];

export function compare(ours: Ours[], xero: Xero[]): string[] {
  const out: string[] = [], seen = new Set<string>();
  const byNo = new Map<string, Xero[]>();
  for (const x of xero) byNo.set(key(x.InvoiceNumber), [...(byNo.get(key(x.InvoiceNumber)) ?? []), x]);
  for (const o of ours) {
    const k = key(o.invoice_number); if (!k) continue;
    seen.add(k);
    if (o.status === "draft") continue;
    const all = byNo.get(k) ?? [], live = all.filter((x) => LIVE.includes(x.Status)), no = `INV-${k}`;
    if (o.status === "void") { if (live.length) out.push(`${no} is void in the dashboard but still open in Xero.`); continue; }
    if (!live.length) { out.push(all.length ? `${no} is void in Xero but not in the dashboard.` : `${no} isn't in Xero.`); continue; }
    if (live.length > 1) { out.push(`${no} is in Xero ${live.length} times.`); continue; }
    const x = live[0], paid = Number(x.AmountPaid ?? 0) + Number(x.AmountCredited ?? 0), ourPaid = Number(o.amount_paid ?? 0);
    if (!same(Number(o.total), Number(x.Total))) out.push(`${no} is ${gbp(Number(o.total))} in the dashboard and ${gbp(Number(x.Total))} in Xero.`);
    if (!same(ourPaid, paid)) out.push(`${no} shows ${gbp(ourPaid)} paid in the dashboard and ${gbp(paid)} in Xero.`);
  }
  // Six-figure numbers (000003) are the CRM's own checkout sales, which the dashboard doesn't hold.
  for (const [k, xs] of byNo) if (k && !seen.has(k) && !/^\d{6}$/.test(k) && xs.some((x) => LIVE.includes(x.Status))) out.push(`INV-${k} is in Xero but not in the dashboard.`);
  return out;
}
