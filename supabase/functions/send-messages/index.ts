// send-messages: sends due booking messages from public.messages (filled by the bookings trigger).
// Runs every 2 minutes from cron. Each person gets their preferred channel (email, SMS or WhatsApp, through the CRM),
// falling back WhatsApp -> SMS -> email if a channel fails, plus an app push if they use the app.
// Confirmations, changes and cancellations also go by email as a record (app_settings.messages.email_copy).
// Test mode (app_settings.messages.mode = 'test') only sends to test_recipients; everyone else's are "held".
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

async function ghl(method: string, path: string, body?: unknown, version = "2021-07-28") {
  const res = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${TOKEN}`, Version: version, Accept: "application/json", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}

async function contactId(m: any, person: any): Promise<string> {
  if (person?.ghl_contact_id) return person.ghl_contact_id;
  const r = await ghl("POST", "/contacts/upsert", { locationId: LOC, country: "GB", email: m.to_email || undefined, phone: m.to_phone || undefined, firstName: person?.first_name || m.to_name || undefined, lastName: person?.last_name || undefined, source: "ClickBSL messages" });
  const id = r?.contact?.id;
  if (!id) throw new Error("no CRM contact");
  if (person?.id) await db.from("people").update({ ghl_contact_id: id }).eq("id", person.id);
  return id;
}

function content(m: any, b: any, cfg: any) {
  const pro = b.support_type === "csw" ? "CSW" : "interpreter";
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
      subject = `We've got your booking request (${b.reference})`;
      lead = `We've got your request for a ${pro} on ${when}. We'll confirm as soon as your ${pro} is booked.`;
      sms = `ClickBSL: we've got your request for a ${pro} on ${when} (ref ${b.reference}). We'll confirm once it's booked.`;
      break;
    case "confirmed":
      if (isPro) { // an interpreter / CSW put straight on a job by the bookings team (Assign now)
        subject = `Job confirmed: ${date}`;
        lead = `You're booked for this job with ${who} on ${when}. Thank you.`;
        sms = `ClickBSL: you're booked for job ${b.reference} with ${who}, ${when}, ${where}.${link ? ` Join: ${link}` : ""}${b.ask_for ? ` Ask for ${b.ask_for}.` : ""}`;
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
      if (m.detail?.reconfirm) {
        subject = isPro ? `Job changed, please accept again: ${b.reference}` : `Booking changed: ${b.reference}`;
        lead = isPro ? `The client has changed this job (${changed}). The new details are below. If you can still do it, please accept it again in your portal.`
          : `Your booking has changed (${changed}). We're checking your ${pro} can do the new details and will confirm again shortly.`;
        sms = isPro ? `ClickBSL: job ${b.reference} has changed (${changed}), now ${when}, ${where}. Please accept again in your portal if you can still do it.`
          : `ClickBSL: booking ${b.reference} changed (${changed}), now ${when}. We'll confirm your ${pro} again shortly.`;
        break;
      }
      subject = `Booking changed: ${b.reference}`;
      lead = `Your booking has changed (${changed}). The details are now below.`;
      sms = `ClickBSL: booking ${b.reference} has changed (${changed}). Now ${when}, ${where}.${link ? ` Join: ${link}` : ""}`;
      break;
    case "cancelled":
      subject = m.detail?.removed ? `Job no longer yours: ${b.reference}` : `Cancelled: ${b.reference} on ${date}`;
      lead = m.detail?.removed ? (m.detail?.changed ? `The client has changed this job (${changed}) and you're not free or covered for the new time, so you're no longer needed for it. Thank you for keeping the time free.` : `You're no longer needed for this job. Thank you for keeping the time free.`) : `This booking on ${when} has been cancelled.`;
      sms = m.detail?.removed ? `ClickBSL: you're no longer needed for job ${b.reference} on ${when}.` : `ClickBSL: booking ${b.reference} on ${when} has been cancelled.`;
      break;
    default: { // reminder
      const soon = m.hours_before >= 24 ? (m.hours_before === 24 ? "tomorrow" : `in ${Math.round(m.hours_before / 24)} days`) : `in ${m.hours_before} hour${m.hours_before === 1 ? "" : "s"}`;
      subject = `Reminder: ${isPro ? "job" : pro} ${soon}`;
      lead = `A reminder that your ${isPro ? "job" : pro + " booking"} is ${soon}: ${when}.`;
      sms = `ClickBSL reminder: ${isPro ? `job with ${who}` : `your ${pro}`} ${soon}, ${when}, ${where}.${link ? ` Join: ${link}` : ""}${isPro && b.ask_for ? ` Ask for ${b.ask_for}.` : ""}`;
    }
  }
  const rows: [string, string][] = [["When", when], ["Where", where]];
  if (b.duration_minutes) rows.push(["Length", `${Math.round(b.duration_minutes / 6) / 10} hours`]);
  if (who && m.kind !== "requested" && !isStaff) rows.push([isPro ? "Client" : label(pro), who]);
  if (isStaff) rows.push(["Client", b.client_name || b.deaf_person_name || ""]);
  if (isPro && b.ask_for) rows.push(["Ask for", b.ask_for]);
  rows.push(["Reference", b.reference]);
  const html = `<div style="background:#f3f6fb;padding:24px 0;font-family:Arial,sans-serif;color:#04193f"><table role="presentation" width="100%" style="max-width:520px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden">
    <tr><td style="height:6px;background:#E6007E"></td></tr>
    <tr><td style="padding:24px 28px"><img src="${LOGO}" alt="ClickBSL" style="height:32px">
    <h2 style="margin:18px 0 6px">${esc(subject)}</h2>
    <p style="margin:0 0 14px">${first ? "Hi " + esc(first) + ", " : ""}${esc(lead)}</p>
    ${m.kind === "cancelled" && !isPro ? "" : `<table role="presentation" style="width:100%;font-size:15px">${rows.map(([k, v]) => `<tr><td style="padding:6px 0;color:#5a6b86;width:100px;vertical-align:top">${k}</td><td style="padding:6px 0;font-weight:bold">${esc(v)}</td></tr>`).join("")}</table>`}
    ${link && m.kind !== "cancelled" ? `<p style="margin:18px 0"><a href="${esc(link)}" style="background:#E6007E;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px;display:inline-block">Join the call</a></p>` : ""}
    ${portal ? `<p style="margin:14px 0 0"><a href="${esc(portal)}" style="color:#004899">${isStaff ? "Open the Bookings page" : isPro ? "Open your portal" : "See your bookings"}</a></p>` : ""}
    ${isStaff ? "" : `<p style="color:#5a6b86;font-size:13px;margin:18px 0 0">Need to change something? ${isPro ? "Reply to this message." : "Use Change on your bookings page, or reply to this message."}</p>`}</td></tr>
    <tr><td style="background:#04193f;color:#fff;padding:14px 28px;font-size:12px">ClickBSL · BSL interpreting and communication support</td></tr></table></div>`;
  return { subject, html, sms: sms.slice(0, 600), push: { title: subject, body: sms.replace(/^ClickBSL( reminder)?: /, "") } };
}

function route(pref: string | null, m: any, ch: any): string[] {
  const has = (c: string) => ch?.[c] !== false && (c === "email" ? !!m.to_email : !!m.to_phone);
  const order = pref === "whatsapp" || pref === "whatsapp_video" ? ["whatsapp", "sms", "email"] : pref === "sms" ? ["sms", "email"] : ["email", "sms"];
  return order.filter(has);
}

Deno.serve(async () => {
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
        const { data: b } = await db.from("bookings").select("*").eq("id", m.booking_id).maybeSingle();
        if (!b) { await done({ status: "cancelled", error: "booking gone" }); out.skipped++; continue; }
        if (b.status === "cancelled" && m.kind !== "cancelled") { await done({ status: "cancelled", error: "booking cancelled" }); out.skipped++; continue; }
        const { data: person } = m.person_id ? await db.from("people").select("*").eq("id", m.person_id).maybeSingle() : { data: null };
        const c = content(m, b, cfg);
        const via: string[] = [], errs: string[] = [];
        const chain = route(m.channel || person?.contact_preference || b.contact_preference, m, M.channels);
        let cid = "";
        if (chain.length) cid = await contactId(m, person);
        // texts need the number on the CRM contact itself
        if (m.to_phone && chain.some((x) => x !== "email")) {
          try {
            const cur = (await ghl("GET", `/contacts/${cid}`)).contact;
            if (cur && !cur.phone) await ghl("PUT", `/contacts/${cid}`, { phone: m.to_phone });
          } catch (e) { errs.push(`phone on CRM contact: ${(e as Error).message}`); }
        }
        for (const ch of chain) {
          try {
            if (ch === "email") await ghl("POST", "/conversations/messages", { type: "Email", contactId: cid, subject: c.subject, html: c.html }, "2021-04-15");
            else await ghl("POST", "/conversations/messages", { type: ch === "whatsapp" ? "WhatsApp" : "SMS", contactId: cid, message: c.sms }, "2021-04-15");
            via.push(ch); break;
          } catch (e) { errs.push(`${ch}: ${(e as Error).message}`); }
        }
        // a written record by email for confirmations, changes and cancellations
        if (via.length && via[0] !== "email" && M.email_copy !== false && m.to_email && M.channels?.email !== false && m.kind !== "reminder") {
          try { await ghl("POST", "/conversations/messages", { type: "Email", contactId: cid, subject: c.subject, html: c.html }, "2021-04-15"); via.push("email"); }
          catch (e) { errs.push(`email copy: ${(e as Error).message}`); }
        }
        // app push, on top of the above
        if (person?.id && M.channels?.push !== false) {
          const { data: toks } = await db.from("push_tokens").select("token").eq("person_id", person.id);
          if (toks?.length) {
            const r = await fetch("https://exp.host/--/api/v2/push/send", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
              body: JSON.stringify(toks.map((t) => ({ to: t.token, title: c.push.title, body: c.push.body, data: { kind: "booking", bookingId: b.id }, sound: "default" }))) });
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
