// offer-alert: when the bookings team sends a job offer, email (and optionally text) the interpreter
// through GHL Conversations, with a link to their portal. Called by a trigger with { id } (the offer id);
// everything is re-read here, and each offer is only alerted once.
import { createClient } from 'npm:@supabase/supabase-js@2.46.1';

const LOC = 'igY5C7yCUh8I0RGTFMWz';
const BASE = 'https://services.leadconnectorhq.com';
const LOGO = 'https://assets.cdn.filesafe.space/jWVYkhK8m7JctGKdVpG4/media/de763ecc-6098-461a-9899-d89da1ae49da.png';
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const TOKEN = Deno.env.get('GHL_TOKEN')!;
const SVC: Record<string, string> = { onsite: 'In person', remote: 'Remote video', on_demand: 'On demand' };
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const label = (s: unknown) => String(s ?? '').replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());

async function ghl(method: string, path: string, body?: unknown, version = '2021-07-28') {
  const res = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, Version: version, Accept: 'application/json', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`GHL ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

Deno.serve(async req => {
  // only the system's own calls carry this key (private.call_fn adds it); anyone else is refused
  const { data: keyOk } = await db.rpc("job_key_ok", { p_key: req.headers.get("x-job-key") ?? "" });
  if (keyOk !== true) return new Response(JSON.stringify({ error: "not allowed" }), { status: 403, headers: { "Content-Type": "application/json" } });
  const p = await req.json().catch(() => ({}));
  const id = String(p.id || '');
  if (!/^[0-9a-f-]{36}$/.test(id)) return json({ ok: false, error: 'bad request' }, 400);
  const { data: o } = await db.from('booking_offers').select('*, booking:bookings(*), interpreter:people!booking_offers_interpreter_id_fkey(*)').eq('id', id).maybeSingle();
  if (!o || !o.booking || !o.interpreter) return json({ ok: false, error: 'not found' }, 404);
  if (o.alerted_at || o.status !== 'sent') return json({ ok: true, skipped: true });
  const b = o.booking, p2 = o.interpreter;
  try {
    const { data: s } = await db.from('app_settings').select('key, value').in('key', ['portal_urls', 'offer_alerts']);
    const cfg = Object.fromEntries((s || []).map(r => [r.key, r.value]));
    const portal = cfg.portal_urls?.interpreter || '';
    const sendEmail = cfg.offer_alerts?.email !== false, sendSms = cfg.offer_alerts?.sms === true;

    let contactId = p2.ghl_contact_id;
    if (!contactId) {
      const r = await ghl('POST', '/contacts/upsert', { locationId: LOC, country: 'GB', email: p2.email, phone: p2.phone, firstName: p2.first_name, lastName: p2.last_name, tags: ['clickbsl-interpreter'] });
      contactId = r.contact.id;
      await db.from('people').update({ ghl_contact_id: contactId }).eq('id', p2.id);
    }

    const date = b.start_date ? new Date(b.start_date + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }) : 'Date to be confirmed';
    const where = b.service === 'onsite' ? [b.town, b.postcode].filter(Boolean).join(', ') || 'In person' : label(b.platform || 'Video');
    const hours = Math.round((b.duration_minutes || 60) / 6) / 10;
    const role = b.support_type === 'csw' ? 'CSW' : b.support_type === 'note_taker' ? 'note-taker' : 'interpreter';
    const rows = [['When', `${date} at ${b.start_time || ''}`], ['Length', `${hours} hour${hours === 1 ? '' : 's'}`], ['Type', `${SVC[b.service] || label(b.service)} · ${label(b.appointment_type)}${b.booking_purpose ? ': ' + label(b.booking_purpose) : ''}`], ...(b.summary ? [['About', b.summary]] : []), ['Where', where]]
      .map(([k, v]) => `<tr><td style="padding:6px 0;color:#5a6b86;width:90px">${k}</td><td style="padding:6px 0;font-weight:bold">${esc(v)}</td></tr>`).join('');
    const html = `<div style="background:#f3f6fb;padding:24px 0;font-family:Arial,sans-serif;color:#04193f"><table role="presentation" width="100%" style="max-width:520px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
      <tr><td style="height:6px;background:#E6007E"></td></tr>
      <tr><td style="padding:24px 28px"><img src="${LOGO}" alt="ClickBSL" style="height:32px">
      <h2 style="margin:18px 0 6px">New job offer${p2.first_name ? ', ' + esc(p2.first_name) : ''}</h2>
      <p style="margin:0 0 14px">There's a new ${role} job you could take:</p>
      <table role="presentation" style="width:100%;font-size:15px">${rows}</table>
      <p style="margin:18px 0 6px">The first ${role} to accept gets the job.</p>
      ${portal ? `<p style="margin:18px 0"><a href="${esc(portal)}" style="background:#E6007E;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;display:inline-block">View and accept</a></p>` : ''}
      <p style="color:#5a6b86;font-size:13px;margin:0">Ref ${esc(b.reference)}</p></td></tr>
      <tr><td style="background:#04193f;color:#fff;padding:14px 28px;font-size:12px">ClickBSL · BSL interpreting and communication support</td></tr></table></div>`;

    const sent: string[] = [];
    if (sendEmail && p2.email) {
      await ghl('POST', '/conversations/messages', { type: 'Email', contactId, subject: `New ${role} job offer: ${date}`, html }, '2021-04-15');
      sent.push('email');
    }
    if (sendSms && p2.phone) {
      await ghl('POST', '/conversations/messages', { type: 'SMS', contactId, message: `ClickBSL: new ${role} job offer, ${date} ${b.start_time || ''}, ${where}. First to accept gets it: ${portal}` }, '2021-04-15');
      sent.push('sms');
    }
    await db.from('booking_offers').update({ alerted_at: new Date().toISOString() }).eq('id', o.id);
    await db.from('sync_log').insert({ direction: 'to_ghl', object: 'offer_alert', platform_id: o.id, ghl_id: contactId, ok: true, payload: { sent } });
    return json({ ok: true, sent });
  } catch (e) {
    await db.from('sync_log').insert({ direction: 'to_ghl', object: 'offer_alert', platform_id: o.id, ok: false, error: String(e) });
    return json({ ok: false, error: String(e) }, 500);
  }
});
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
