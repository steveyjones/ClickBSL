// ghl-import: GHL -> Supabase.
// GHL workflows call this with a booking reference (?reference= in the URL, JSON { reference }, or customData.reference).
// The function fetches the record from GHL itself, so a caller can only trigger an import of a real
// GHL record, never push its own data in. A call without the job key is also ignored unless the GHL record has changed
// since its last import, and never learns whether a booking exists.
import { createClient } from 'npm:@supabase/supabase-js@2.46.1';

const LOC = 'igY5C7yCUh8I0RGTFMWz';
const BASE = 'https://services.leadconnectorhq.com';
const CLIENT_ASSOC = '6b0e0910505437a4a5efe3fa';
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const TOKEN = Deno.env.get('GHL_TOKEN')!;

const ENUMS: Record<string, string[]> = {
  status: ['requested', 'offered', 'confirmed', 'in_progress', 'completed', 'timesheet_in', 'invoiced', 'paid', 'cancelled', 'unfilled'],
  service: ['onsite', 'remote', 'on_demand'],
  support_type: ['interpreter', 'csw'],
  appointment_type: ['medical', 'work', 'education', 'legal', 'social_care', 'other'],
  repeats: ['once', 'weekly', 'fortnightly', 'monthly'],
  platform: ['clickbsl_video', 'zoom', 'teams', 'google_meet', 'phone'],
  interpreter_preference: ['any', 'specific', 'female', 'male'],
  funding_type: ['atw', 'employer', 'public_body', 'minutes', 'subscription', 'self_pay'],
  contact_preference: ['email', 'sms', 'whatsapp_video'],
  source: ['web_form', 'app', 'ops', 'psim_import'],
};
const TEXT = ['start_time', 'address', 'town', 'postcode', 'ask_for', 'meeting_link', 'preferred_interpreter', 'atw_reference', 'organisation', 'po_number',
  'invoice_email', 'client_name', 'client_email', 'client_phone', 'deaf_person_name', 'interpreter_name', 'interpreter_email', 'coworker_name', 'notes'];
const NUM = ['duration_minutes', 'interpreters_needed', 'actual_minutes'];
const MONEY = ['charge_total', 'interpreter_fee', 'travel_mileage'];

async function ghl(method: string, path: string, body?: unknown) {
  const res = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, Version: '2021-07-28', Accept: 'application/json', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`GHL ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

Deno.serve(async req => {
  const { data: keyOk } = await db.rpc('job_key_ok', { p_key: req.headers.get('x-job-key') ?? '' });
  const reply = (b: unknown, status: number) => keyOk === true ? json(b, status) : json({ ok: true });
  let p: Record<string, unknown> = {};
  try { p = await req.json(); } catch { /* empty */ }
  const cd = (p.customData ?? p.custom_data ?? {}) as Record<string, unknown>;
  const qs = new URL(req.url).searchParams.get('reference');
  const ref = String(qs || p.reference || cd.reference || p.booking_reference || '').trim();
  if (!/^[A-Za-z0-9-]{4,40}$/.test(ref)) return json({ ok: false, error: 'reference required' }, 400);
  try {
    let rec: any = null;
    for (let i = 0; i < 5 && !rec; i++) {
      if (i) await new Promise(r => setTimeout(r, 2000));
      const found = await ghl('POST', '/objects/custom_objects.bookings/records/search', { locationId: LOC, page: 1, pageLimit: 20, query: ref });
      rec = (found.records || []).find((r: any) => r.properties?.booking_reference === ref) || null;
    }
    if (!rec) return reply({ ok: false, error: 'booking not found in GHL' }, 404);
    // Search results can lag behind recent edits, so read the record itself for current values.
    const fresh = await ghl('GET', `/objects/custom_objects.bookings/records/${rec.id}?locationId=${LOC}`);
    const changed = fresh.record?.updatedAt ?? rec.updatedAt;
    if (keyOk !== true && changed) {
      const { data: last } = await db.from('sync_log').select('at').eq('direction', 'from_ghl').eq('object', 'bookings').eq('ghl_id', rec.id).eq('ok', true).order('at', { ascending: false }).limit(1).maybeSingle();
      // five minutes' grace, so an edit made while an import was running is never missed
      if (last && new Date(changed).getTime() < new Date(last.at).getTime() - 5 * 60e3) return json({ ok: true });
    }
    const pr = fresh.record?.properties || rec.properties || {};

    const row: Record<string, unknown> = { reference: ref, ghl_record_id: rec.id };
    for (const [k, list] of Object.entries(ENUMS)) if (list.includes(pr[k])) row[k] = pr[k];
    for (const k of TEXT) if (pr[k] != null && pr[k] !== '') row[k] = String(pr[k]);
    for (const k of NUM) if (pr[k] != null && Number.isFinite(Number(pr[k]))) row[k] = Number(pr[k]);
    for (const k of MONEY) if (pr[k]?.value != null) row[k] = Number(pr[k].value);
    if (/^\d{4}-\d{2}-\d{2}/.test(String(pr.start_date || ''))) row.start_date = String(pr.start_date).slice(0, 10);
    if (!row.service) row.service = 'remote';
    if (!row.duration_minutes) row.duration_minutes = 60;

    const rel = (rec.relations || []).find((r: any) => r.objectKey === 'contact' && r.associationId === CLIENT_ASSOC);
    if (rel?.recordId) {
      const { contact: c } = await ghl('GET', `/contacts/${rel.recordId}`);
      let personId: string | null = null;
      const { data: byGhl } = await db.from('people').select('id').eq('ghl_contact_id', c.id).maybeSingle();
      if (byGhl) personId = byGhl.id;
      else if (c.email) {
        const { data: byEmail } = await db.from('people').select('id').ilike('email', c.email).maybeSingle();
        if (byEmail) { personId = byEmail.id; await db.from('people').update({ ghl_contact_id: c.id }).eq('id', personId); }
      }
      if (!personId) {
        const { data: made, error } = await db.from('people').insert({ ghl_contact_id: c.id, roles: ['client'], first_name: c.firstName || null, last_name: c.lastName || null, email: c.email ? String(c.email).toLowerCase() : null, phone: c.phone || null, organisation: c.companyName || null }).select('id').single();
        if (error) throw error;
        personId = made.id;
      }
      row.client_id = personId;
    }

    const { data: saved, error } = await db.from('bookings').upsert(row, { onConflict: 'reference' }).select('id').single();
    if (error) throw error;
    await db.from('sync_log').insert({ direction: 'from_ghl', object: 'bookings', platform_id: saved.id, ghl_id: rec.id, ok: true });
    return reply({ ok: true, id: saved.id }, 200);
  } catch (e) {
    await db.from('sync_log').insert({ direction: 'from_ghl', object: 'bookings', ghl_id: null, ok: false, error: String(e), payload: { reference: ref } });
    return reply({ ok: false, error: String(e) }, 500);
  }
});
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
