// send-messages: sends due booking messages from public.messages (filled by the bookings trigger).
// Runs every 2 minutes from cron. Each person gets their preferred channel (email, SMS or WhatsApp, through the CRM),
// falling back WhatsApp -> SMS -> email if the CRM refuses a channel, plus an app push if they use the app.
// Everything also goes by email (app_settings.messages.email_copy), reminders included: the CRM accepts a text or WhatsApp
// and only marks it failed afterwards (no number, no WhatsApp subscription, no approved template), so the fallback never sees it.
// Test mode (app_settings.messages.mode = 'test') only sends to test_recipients; everyone else's are "held".
// Reminders: 7 days, 48 hours and 15 minutes ("join now", remote only) before (app_settings.messages.reminder_minutes).
// Document reminders (kind 'document', no booking): NRCPD, DBS or insurance expiring, queued daily by private.plan_document_reminders().
// Bank details changes (kind 'bank_details', no booking): a confirmation to the worker and an alert to finance, queued by private.save_bank_details().
import { createClient } from "npm:@supabase/supabase-js@2.46.1";

const LOC = "igY5C7yCUh8I0RGTFMWz";
const BASE = "https://services.leadconnectorhq.com";
const LOGO = "https://assets.cdn.filesafe.space/jWVYkhK8m7JctGKdVpG4/media/de763ecc-6098-461a-9899-d89da1ae49da.png";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const TOKEN = Deno.env.get("GHL_TOKEN")!;
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const label = (s: unknown) => String(s ?? "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const PLATFORM: Record<string, string> = { clickbsl_video: "ClickBSL video", zoom: "Zoom", teams: "Microsoft Teams", google_meet: "Google Meet", phone: "Phone call" };
const CHANGE: Record<string, string> = { time: "date or time", length: "length", place: "address", link: "video link", professional: "interpreter", service: "in person or remote", type: "appointment type", notes: "notes" };
const DOC: Record<string, string> = { nrcpd: "NRCPD registration", dbs: "DBS certificate", insurance: "professional indemnity insurance", rtw: "permission to work in the UK" };
// +44 form, which the CRM needs; null if it isn't a usable number
function ukPhone(v: unknown): string | null {
  const s = String(v ?? "").replace(/\(0\)/g, "").replace(/[^\d+]/g, "");
  return /^\+\d{8,15}$/.test(s) ? s : /^00\d{8,15}$/.test(s) ? "+" + s.slice(2) : /^44\d{9,10}$/.test(s) ? "+" + s : /^0\d{9,10}$/.test(s) ? "+44" + s.slice(1) : null;
}
const hoursText = (mins: number) => mins < 60 ? `${mins} minutes` : `${Math.round(mins / 6) / 10} hour${mins === 60 ? "" : "s"}`;
const ukDate = (d: string) => new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

// shared email layout
function wrap(subject: string, first: string, lead: string, middle: string, foot: string) {
  return `<div style="background:#f3f6fb;padding:24px 0;font-family:Arial,sans-serif;color:#04193f"><table role="presentation" width="100%" style="max-width:520px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
    <tr><td style="height:6px;background:#E6007E"></td></tr>
    <tr><td style="padding:24px 28px"><img src="${LOGO}" alt="ClickBSL" style="height:32px">
    <h2 style="margin:18px 0 6px">${esc(subject)}</h2>
    <p style="margin:0 0 14px">${first ? "Hi " + esc(first) + ", " : ""}${esc(lead)}</p>
    ${middle}
    <p style="color:#5a6b86;font-size:13px;margin:18px 0 0">${foot}</p></td></tr>
    <tr><td style="background:#04193f;color:#fff;padding:14px 28px;font-size:12px">ClickBSL · BSL interpreting and communication support</td></tr></table></div>`;
}
const button = (href: string, text: string) => `<p style="margin:18px 0"><a href="${esc(href)}" style="background:#E6007E;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;display:inline-block">${esc(text)}</a></p>`;

// an interpreter's or CSW's NRCPD, DBS or insurance is about to run out (or has)
function docContent(m: any, cfg: any) {
  const doc = DOC[m.detail?.doc] || "document", days = Number(m.detail?.days ?? 0), date = ukDate(m.detail?.expiry);
  const first = String(m.to_name || "").split(" ")[0];
  const portal = cfg.portal_urls?.interpreter;
  // days = real days left when it was queued (0 = expires today, negative = already expired)
  const soon = days > 1 ? `expires in ${days} days` : days === 1 ? "expires tomorrow" : days === 0 ? "expires today" : "has expired";
  const subject = `Your ${doc} ${soon}`;
  const lead = days >= 0
    ? `Your ${doc} runs out on ${date}. Please upload the renewed one in your dashboard (Documents → Upload a renewed document) so we can keep offering you work.`
    : `Your ${doc} ran out on ${date}. Until we've checked a renewed one, we can't offer you sessions after that date. Please upload it in your dashboard (Documents → Upload a renewed document).`;
  const sms = `ClickBSL: your ${doc} ${days >= 0 ? `expires on ${date}` : `expired on ${date}`}. Please upload the renewal in your dashboard${portal ? `: ${portal}` : ""}`;
  const html = wrap(subject, first, lead, portal ? button(portal, "Upload a renewed document") : "", "Already renewed? Upload it and we'll check it. Questions? Reply to this message.");
  return { subject, html, sms: sms.slice(0, 600), push: { title: subject, body: sms.replace(/^ClickBSL: /, "") } };
}

// someone's bank details for their pay were added or changed (details arrive masked)
function bankContent(m: any) {
  const d = m.detail || {}, toFinance = d.to === "finance";
  const first = toFinance ? "" : String(m.to_name || "").split(" ")[0];
  const who = d.source === "finance" ? `the finance team${d.by ? ` (${d.by})` : ""}` : toFinance ? `${d.worker} in their dashboard` : "you, in your dashboard";
  const subject = toFinance ? `Bank details ${d.first ? "added" : "changed"}: ${d.worker}` : `Your bank details for ClickBSL pay were ${d.first ? "added" : "changed"}`;
  const lead = toFinance
    ? `${d.worker}'s bank details for their pay were ${d.first ? "added" : "changed"} by ${who} on ${d.at}.`
    : `Your bank details for your ClickBSL pay were ${d.first ? "added" : "changed"} by ${who} on ${d.at}.`;
  const rows: [string, string][] = [["Name on account", d.account_name], ["Sort code", d.sort], ["Account", d.account]];
  if (!d.first) rows.push(["Before", `${d.old_sort} · ${d.old_account}`]);
  const middle = `<table role="presentation" style="width:100%;font-size:15px">${rows.map(([k, v]) => `<tr><td style="padding:6px 0;color:#5a6b86;width:130px;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;font-weight:bold">${esc(v)}</td></tr>`).join("")}</table>`;
  const foot = toFinance
    ? (d.first ? "The next pay run's Revolut file will use these details." : "Before the next payment, check this change is genuine with them, using a phone number you already have (not one from an email). The next pay run's Revolut file will use the new details.")
    : "If you didn't make this change, contact the ClickBSL team straight away, before your next payment. You can see your details in your dashboard under Bank details.";
  const sms = toFinance ? `ClickBSL: ${d.worker}'s bank details were ${d.first ? "added" : "changed"} (${d.sort}, ${d.account}).` : `ClickBSL: your bank details for pay were ${d.first ? "added" : "changed"} (${d.sort}, ${d.account}). Not you? Contact us straight away.`;
  return { subject, html: wrap(subject, first, lead, middle, foot), sms, push: { title: subject, body: sms.replace(/^ClickBSL: /, "") } };
}

async function ghl(method: string, path: string, body?: unknown, version = "2021-07-28") {
  const res = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, Version: version, Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

async function contactId(m: any, person: any): Promise<string> {
  if (person?.ghl_contact_id) return person.ghl_contact_id;
  const r = await ghl("POST", "/contacts/upsert", { locationId: LOC, country: "GB", email: m.to_email || undefined, phone: m.to_email ? undefined : m.to_phone || undefined, firstName: person?.first_name || m.to_name || undefined, lastName: person?.last_name || undefined, source: "ClickBSL messages" });
  const id = r?.contact?.id;
  if (!id) throw new Error("no CRM contact");
  if (m.to_email && m.to_phone && !r?.contact?.phone) await ghl("PUT", `/contacts/${id}`, { phone: m.to_phone }).catch((e) => console.error("crm phone", String(e)));
  if (person?.id) await db.from("people").update({ ghl_contact_id: id }).eq("id", person.id);
  return id;
}

function content(m: any, b: any, cfg: any) {
  const pro = b.support_type === "csw" ? "CSW" : b.support_type === "note_taker" ? "note-taker" : "interpreter";
  const isPro = m.role === "interpreter" || m.role === "coworker";
  const date = b.start_date ? new Date(b.start_date + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" }) : "date to be confirmed";
  const when = `${date}${b.start_time ? " at " + b.start_time : ""}`;
  const where = b.service === "onsite" ? [b.address, b.town, b.postcode].filter(Boolean).join(", ") || "in person" : PLATFORM[b.platform] || "video call";
  const link = b.service !== "onsite" && b.meeting_link ? b.meeting_link : "";
  const isStaff = m.role === "staff";
  const portal = isStaff ? cfg.portal_urls?.bookings : isPro ? cfg.portal_urls?.interpreter : cfg.portal_urls?.client;
  const who = isPro ? (b.deaf_person_name || b.client_name || "the client") : (b.interpreter_name || "");
  const first = isStaff ? "" : String(m.to_name || "").split(" ")[0];
  const changed = ((m.detail?.changes || []) as string[]).map((c) => CHANGE[c] || c).join(", ");
  let subject = "", lead = "", sms = "";
  switch (m.kind) {
    case "requested":
      if (m.detail?.reinstated) { // staff undid a cancellation and nobody is booked yet
        subject = `Your booking is back on: ${b.reference}`;
        lead = `Your booking for a ${pro} on ${when} was cancelled, but it's now back on. We'll confirm as soon as your ${pro} is booked.`;
        sms = `ClickBSL: your booking for a ${pro} on ${when} (ref ${b.reference}) is back on. We'll confirm once your ${pro} is booked.`;
        break;
      }
      subject = `We've got your booking request (${b.reference})`;
      lead = `We've got your request for a ${pro} on ${when}. We'll confirm as soon as your ${pro} is booked.`;
      sms = `ClickBSL: we've got your request for a ${pro} on ${when} (ref ${b.reference}). We'll confirm once it's booked.`;
      break;
    case "confirmed":
      if (isPro) { // an interpreter / CSW put straight on a job by the bookings team (Assign now)
        subject = `Job confirmed: ${date}`;
        lead = `${m.detail?.reinstated ? "This job was cancelled, but it's now back on. " : ""}You're booked for this job with ${who} on ${when}. Thank you.`;
        sms = `ClickBSL: ${m.detail?.reinstated ? "a cancelled job is back on. You" : "you"}'re booked for job ${b.reference} with ${who}, ${when}, ${where}.${link ? ` Join: ${link}` : ""}${b.ask_for ? ` Ask for ${b.ask_for}.` : ""}`;
        break;
      }
      subject = `Booked: your ${pro} on ${date}`;
      lead = `Your ${pro} is booked for ${when}${who ? `. ${who} will be with you` : ""}.`;
      sms = `ClickBSL: your ${pro} is booked for ${when}, ${where}${who ? ` with ${who}` : ""}.${link ? ` Join: ${link}` : ""} Ref ${b.reference}`;
      break;
    case "amended":
      if (isStaff) { // a client changed their own booking (amend_booking)
        const d = m.detail || {}, bf = d.before || {};
        const next = d.outcome === "reconfirm" ? `Re-offered to ${(d.reoffered || []).join(" and ")} to accept again.${(d.released || []).length ? ` ${(d.released || []).join(" and ")} couldn't do the new time and has been released.` : ""} Watch it in the unfilled queue.`
          : d.outcome === "requeued" ? `${(d.released || []).join(" and ") || "The interpreter"} couldn't do the new time and has been released. It's back in the unfilled queue: please send offers.`
          : `No action needed: ${bf.pro ? bf.pro + " stays booked" : "any open offers now show the new details"}.`;
        subject = `${d.outcome === "updated" ? "Client changed" : "Action: client changed"} ${b.reference}`;
        lead = `${d.by || "The client"} changed ${b.reference} (${changed}). Before: ${bf.when || ""}, ${bf.minutes ? bf.minutes + " mins" : ""}${bf.place ? ", " + bf.place : ""}.${d.reason ? ` Reason: "${d.reason}".` : ""} ${next}`;
        sms = `ClickBSL: ${b.reference} changed by the client (${changed}).`;
        break;
      }
      if (m.detail?.finding) { // staff took the interpreter off; someone new isn't booked yet
        subject = `Change to your booking: ${b.reference}`;
        lead = `The ${pro} booked for ${when} can't do it now. We're finding you someone else and will confirm as soon as they're booked. Your booking still stands.`;
        sms = `ClickBSL: the ${pro} for your booking on ${when} (ref ${b.reference}) has changed. We're finding someone else and will confirm soon.`;
        break;
      }
      if (m.detail?.reconfirm) {
        subject = isPro ? `Job changed, please accept again: ${b.reference}` : `Booking changed: ${b.reference}`;
        lead = isPro ? `${m.detail?.staff ? "This job has changed" : "The client has changed this job"} (${changed}). The new details are below. If you can still do it, please accept it again in your dashboard.`
          : `Your booking has changed (${changed}). We're checking your ${pro} can do the new details and will confirm again shortly.`;
        sms = isPro ? `ClickBSL: job ${b.reference} has changed (${changed}), now ${when}, ${where}. Please accept again in your dashboard if you can still do it.`
          : `ClickBSL: booking ${b.reference} changed (${changed}), now ${when}. We'll confirm your ${pro} again shortly.`;
        break;
      }
      subject = `Booking changed: ${b.reference}`;
      lead = `Your booking has changed (${changed}). The details are now below.`;
      sms = `ClickBSL: booking ${b.reference} has changed (${changed}). Now ${when}, ${where}.${link ? ` Join: ${link}` : ""}`;
      break;
    case "cancelled":
      if (isStaff) { // a client cancelled their own booking (private.client_cancelled)
        const d = m.detail || {}, list = (a: string[]) => (a || []).join(" and "), many = Number(d.sessions) > 1;
        const told = d.told || [], tell = d.tell || [], offered = d.offered || [], live = cfg.messages?.mode === "live";
        const next: string[] = [];
        if (told.length) next.push(live ? `${list(told)} ${told.length > 1 ? "were" : "was"} booked, and we're messaging them automatically.${d.soon ? " It's short notice, so please check they've seen it." : ""}`
          : `${list(told)} ${told.length > 1 ? "were" : "was"} booked. Messages are in test mode, so they may not have been told: please let them know.`);
        if (tell.length) next.push(`Please tell ${list(tell)}: they had this job, but it wasn't confirmed yet, so they don't get an automatic message.`);
        if (offered.length) next.push(`${list(offered)} had an offer they hadn't answered. They can't accept it now, but they haven't been told.`);
        if (!next.length) next.push("Nobody was booked, so there's nobody to tell.");
        const act = tell.length || (told.length && (d.soon || !live));
        subject = `${act ? "Action: client" : "Client"} cancelled ${b.reference} on ${date}`;
        lead = `${d.by || "The client"} cancelled ${many ? `${d.sessions} sessions in a series, from ${when}${d.last_date ? ` to ${ukDate(d.last_date)}` : ""}` : `the booking on ${when}`}.${d.reason ? ` Reason: "${d.reason}".` : ""}${Number(d.charge) > 0 ? ` A late cancellation charge of £${Number(d.charge).toFixed(2)} was added.` : ""} ${next.join(" ")}`;
        sms = `ClickBSL: client cancelled ${b.reference}, ${when}.`;
        break;
      }
      subject = m.detail?.removed ? `Job no longer yours: ${b.reference}` : `Cancelled: ${b.reference} on ${date}`;
      lead = m.detail?.removed ? (m.detail?.changed ? `The client has changed this job (${changed}) and you're not free or covered for the new time, so you're no longer needed for it. Thank you for keeping the time free.` : m.detail?.pulled_out ? `We've taken you off this job, as you can't do it any more. Thank you for letting us know.` : `You're no longer needed for this job. Thank you for keeping the time free.`) : `This booking on ${when} has been cancelled.${!isPro && Number(b.charge_total) > 0 ? ` As it was cancelled at short notice, a late cancellation charge of £${Number(b.charge_total).toFixed(2)} applies, in line with our cancellation terms.` : ""}`;
      sms = m.detail?.removed ? (m.detail?.pulled_out ? `ClickBSL: we've taken you off job ${b.reference} on ${when}. Thank you for letting us know.` : `ClickBSL: you're no longer needed for job ${b.reference} on ${when}.`) : `ClickBSL: booking ${b.reference} on ${when} has been cancelled.`;
      break;
    default: { // reminder
      const mins = m.minutes_before ?? (m.hours_before ?? 0) * 60;
      if (mins < 60) { // "join now", remote sessions only
        subject = `Starting in ${mins} minutes: join now`;
        lead = link ? `Your ${isPro ? "job" : pro + " session"} starts in ${mins} minutes (${when}). Use the button below to join.`
                    : `Your ${isPro ? "job" : pro + " session"} starts in ${mins} minutes (${when}). Open the ClickBSL app or your dashboard to join.`;
        sms = `ClickBSL: ${isPro ? `job with ${who}` : `your ${pro}`} starts in ${mins} min. ${link ? `Join now: ${link}` : "Open the ClickBSL app or your dashboard to join."}`;
        break;
      }
      const h = mins / 60, d = h / 24;
      const soon = h >= 24 ? (h === 24 ? "tomorrow" : d === 7 ? "in a week" : `in ${Number.isInteger(d) ? d : Math.round(d)} days`) : `in ${Math.round(h)} hour${Math.round(h) === 1 ? "" : "s"}`;
      subject = `Reminder: ${isPro ? "job" : pro} ${soon}`;
      lead = `A reminder that your ${isPro ? "job" : pro + " booking"} is ${soon}: ${when}.`;
      sms = `ClickBSL reminder: ${isPro ? `job with ${who}` : `your ${pro}`} ${soon}, ${when}, ${where}.${link ? ` Join: ${link}` : ""}${isPro && b.ask_for ? ` Ask for ${b.ask_for}.` : ""}`;
    }
  }
  const rows: [string, string][] = [["When", when], ["Where", where]];
  if (b.duration_minutes) rows.push(["Length", hoursText(b.duration_minutes)]);
  if (who && m.kind !== "requested" && !isStaff) rows.push([isPro ? "Client" : label(pro), who]);
  if (isStaff) rows.push(["Client", b.client_name || b.deaf_person_name || ""]);
  if (isPro && b.ask_for) rows.push(["Ask for", b.ask_for]);
  rows.push(["Reference", b.reference]);
  const middle = `${m.kind === "cancelled" && !isPro && !isStaff ? "" : `<table role="presentation" style="width:100%;font-size:15px">${rows.map(([k, v]) => `<tr><td style="padding:6px 0;color:#5a6b86;width:100px;vertical-align:top">${k}</td><td style="padding:6px 0;font-weight:bold">${esc(v)}</td></tr>`).join("")}</table>`}
    ${link && m.kind !== "cancelled" ? button(link, m.kind === "reminder" ? "Join now" : "Join the call") : ""}
    ${portal ? `<p style="margin:14px 0 0"><a href="${esc(portal)}" style="color:#004899">${isStaff ? "Open the Bookings page" : isPro ? "Open your dashboard" : "See your bookings"}</a></p>` : ""}`;
  const html = wrap(subject, first, lead, middle, isStaff ? "Sent to the bookings team when a client changes or cancels a booking." : isPro ? "Need to change something? Reply to this message." : "Need to change something? Use Change on your bookings page, or reply to this message.");
  return { subject, html, sms: sms.slice(0, 600), push: { title: subject, body: sms.replace(/^ClickBSL( reminder)?: /, "") } };
}

function route(pref: string | null, m: any, ch: any): string[] {
  const has = (c: string) => ch?.[c] !== false && (c === "email" ? !!m.to_email : !!m.to_phone);
  const order = pref === "whatsapp" || pref === "whatsapp_video" ? ["whatsapp", "sms", "email"] : pref === "sms" ? ["sms", "email"] : ["email", "sms"];
  return order.filter(has);
}

Deno.serve(async (req) => {
  // only the system's own calls carry this key (private.call_fn adds it); anyone else is refused
  const { data: keyOk } = await db.rpc("job_key_ok", { p_key: req.headers.get("x-job-key") ?? "" });
  if (keyOk !== true) return new Response(JSON.stringify({ error: "not allowed" }), { status: 403, headers: { "Content-Type": "application/json" } });
  const out = { sent: 0, held: 0, failed: 0, skipped: 0 };
  try {
    const { data: s } = await db.from("app_settings").select("key, value").in("key", ["messages", "portal_urls"]);
    const cfg: any = Object.fromEntries((s || []).map((r) => [r.key, r.value]));
    const M = cfg.messages || {};
    const testTo = new Set(((M.test_recipients || []) as string[]).map((e) => e.toLowerCase()));
    const { data: due, error } = await db.rpc("claim_messages", { p_limit: 50 });
    if (error) throw error;
    for (const m of due || []) {
      const done = (patch: Record<string, unknown>) => db.from("messages").update(patch).eq("id", m.id);
      try {
        if (M.mode === "off") { await done({ status: "held", error: "Messages are switched off" }); out.held++; continue; }
        if (M.mode !== "live" && !m.detail?.force && !testTo.has(String(m.to_email || "").toLowerCase())) {
          await done({ status: "held", error: "Test mode: only sent to test recipients" }); out.held++; continue;
        }
        const isDoc = m.kind === "document" || m.kind === "bank_details";
        const { data: b } = isDoc ? { data: null } : await db.from("bookings").select("*").eq("id", m.booking_id).maybeSingle();
        if (!isDoc && !b) { await done({ status: "cancelled", error: "booking gone" }); out.skipped++; continue; }
        if (b && b.status === "cancelled" && m.kind !== "cancelled") { await done({ status: "cancelled", error: "booking cancelled" }); out.skipped++; continue; }
        const { data: person } = m.person_id ? await db.from("people").select("*").eq("id", m.person_id).maybeSingle() : { data: null };
        // renewed since this was queued: nothing to say
        if (m.kind === "document" && person && person[`${m.detail?.doc}_expiry`] !== m.detail?.expiry) { await done({ status: "cancelled", error: "Document renewed" }); out.skipped++; continue; }
        const c = m.kind === "bank_details" ? bankContent(m) : isDoc ? docContent(m, cfg) : content(m, b, cfg);
        const via: string[] = [], errs: string[] = [];
        let chain = route(m.channel || person?.contact_preference || b?.contact_preference, m, M.channels);
        let cid = "";
        if (chain.length) cid = await contactId(m, person);
        // the CRM texts the number on its own contact, so that must be the person's current number (they can change it in their dashboard)
        if (chain.some((x) => x !== "email")) {
          try {
            const want = ukPhone(person?.phone || m.to_phone);
            if (!want) throw new Error("not a usable number");
            const cur = (await ghl("GET", `/contacts/${cid}`)).contact;
            if (!cur?.phone || (chain[0] !== "email" && ukPhone(cur.phone) !== want)) await ghl("PUT", `/contacts/${cid}`, { phone: want });
          } catch (e) { // never text a number that may be out of date
            errs.push(`phone on CRM contact: ${(e as Error).message}`);
            chain = m.to_email && M.channels?.email !== false ? ["email"] : [];
          }
        }
        for (const ch of chain) {
          try {
            if (ch === "email") await ghl("POST", "/conversations/messages", { type: "Email", contactId: cid, subject: c.subject, html: c.html }, "2021-04-15");
            else await ghl("POST", "/conversations/messages", { type: ch === "whatsapp" ? "WhatsApp" : "SMS", contactId: cid, message: c.sms }, "2021-04-15");
            via.push(ch); break;
          } catch (e) { errs.push(`${ch}: ${(e as Error).message}`); }
        }
        // always by email too
        if (via.length && via[0] !== "email" && M.email_copy !== false && m.to_email && M.channels?.email !== false) {
          try { await ghl("POST", "/conversations/messages", { type: "Email", contactId: cid, subject: c.subject, html: c.html }, "2021-04-15"); via.push("email"); }
          catch (e) { errs.push(`email copy: ${(e as Error).message}`); }
        }
        // app push, on top of the above
        if (person?.id && M.channels?.push !== false) {
          const { data: toks } = await db.from("push_tokens").select("token").eq("person_id", person.id);
          if (toks?.length) {
            const r = await fetch("https://exp.host/--/api/v2/push/send", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
              body: JSON.stringify(toks.map((t) => ({ to: t.token, title: c.push.title, body: c.push.body, data: isDoc ? { kind: m.kind, doc: m.detail?.doc } : { kind: "booking", bookingId: b.id }, sound: "default" }))) });
            if (r.ok) via.push("push"); else errs.push(`push: ${r.status}`);
          }
        }
        if (!via.length) {
          await done({ status: "failed", error: errs.join(" | ") || "No email or phone number to send to", sent_via: via });
          out.failed++;
        } else {
          await done({ status: "sent", sent_at: new Date().toISOString(), sent_via: via, error: errs.length ? errs.join(" | ") : null });
          out.sent++;
        }
      } catch (e) {
        await done({ status: m.attempts >= 3 ? "failed" : "scheduled", send_at: new Date(Date.now() + 10 * 60e3).toISOString(), error: String((e as Error).message || e).slice(0, 500) });
        out.failed++;
      }
    }
    return json(out);
  } catch (e) {
    return json({ ...out, error: String((e as Error).message || e) }, 500);
  }
});
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
