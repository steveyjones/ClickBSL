// Video relay (VRS): rings an ordinary phone for an on-demand "Call" and joins it into the Daily video room.
//
// How a live call works:
//   1. The interpreter taps Dial → { action: 'start', call_id, number? } (signed-in interpreter on the call, or staff).
//   2. We switch on SIP dial-in for the call's Daily room and read its SIP address.
//   3. We ask Twilio (Steve's own account) to ring the number from app_settings.vrs.caller_id. When it's
//      answered, Twilio runs the TwiML we pass, which dials the room's SIP address: the hearing person
//      joins the video call as a voice-only participant.
//   4. Twilio reports ringing / answered / completed to this function (action 'status', signed with a
//      per-call key in the URL), and calls.dial_status follows it, so the app and web dashboard update live.
//   5. { action: 'stop' } (interpreter) or { action: 'hangup' } (from end_call's trigger) ends the phone leg.
//
// app_settings.vrs.mode = 'test' (the default) places no real calls: the phone leg is simulated.
// Secrets: TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET (Twilio › Account › API keys), DAILY_API_KEY.
// Deploy with --no-verify-jwt: Twilio's status callbacks carry no Supabase token (they're checked by key instead).
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const LIVE = ["dialing", "ringing", "answered"];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  try {
    // ── Twilio status callback (form-encoded) ──
    if (url.searchParams.get("action") === "status") return await twilioStatus(req, url, db);

    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "");
    const callId = String(body.call_id ?? "");
    const { data: call } = await db.from("calls").select("*").eq("id", callId).maybeSingle();
    if (!call) return json({ error: "call not found" }, 404);

    // ── From end_call's trigger: the call has finished, hang up the phone if Twilio still has it ──
    if (action === "hangup") {
      if (call.status === "active") return json({ error: "call still active" }, 409);
      if (call.dial_ref && !call.dial_test) await twilioHangup(call.dial_ref).catch(() => {});
      return json({ ok: true });
    }

    // Everything else needs the interpreter on this call (or staff).
    const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
    const { data: u } = await db.auth.getUser(jwt);
    if (!u?.user) return json({ error: "not signed in" }, 401);
    const { data: me } = await db.from("people").select("id,roles").eq("auth_user_id", u.user.id).maybeSingle();
    if (!me) return json({ error: "no profile" }, 403);
    const staff = (me.roles ?? []).some((r: string) => ["admin", "ops"].includes(r));
    if (!(call.interpreter_id === me.id || staff)) return json({ error: "Only the interpreter on this call can dial" }, 403);
    if (call.status !== "active") return json({ error: `call is ${call.status}` }, 409);

    if (action === "stop") {
      if (call.dial_ref && !call.dial_test && LIVE.includes(call.dial_status)) await twilioHangup(call.dial_ref);
      await db.from("calls").update(closeLeg(call, "ended")).eq("id", call.id);
      return json({ ok: true });
    }

    if (action !== "start") return json({ error: "unknown action" }, 400);
    if (LIVE.includes(call.dial_status)) return json({ error: "The phone is already ringing or connected. Hang up first." }, 409);

    // The interpreter can correct or type the number (e.g. the client signs it during the call).
    const typed = String(body.number ?? "").trim() || call.dial_number;
    if (!typed) return json({ error: "Type the number to ring." }, 400);
    const { data: number, error: numErr } = await db.rpc("vrs_normalise_number", { p_number: typed });
    if (numErr || !number) return json({ error: numErr?.message ?? "That doesn't look like a phone number." }, 400);
    const label = String(body.label ?? "").trim().slice(0, 60) || call.dial_label || null;

    const { data: s } = await db.from("app_settings").select("value").eq("key", "vrs").maybeSingle();
    const vrs = (s?.value ?? {}) as { mode?: string; caller_id?: string; ring_seconds?: number };
    const live = vrs.mode === "live";

    const base = { dial_number: number, dial_label: label, dial_error: null, dial_started_at: new Date().toISOString(),
      dial_answered_at: null, dial_ended_at: null, phone_minutes: null };

    if (!live) {
      // Test mode: nothing is rung. Show "answered" straight away so the flow can be tried end to end.
      await db.from("calls").update({ ...base, dial_status: "answered", dial_test: true, dial_ref: `test-${crypto.randomUUID().slice(0, 8)}`,
        dial_answered_at: new Date().toISOString() }).eq("id", call.id);
      return json({ ok: true, test: true });
    }

    for (const k of ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET", "DAILY_API_KEY"]) {
      if (!Deno.env.get(k)) return json({ error: `Phone calls aren't set up yet (${k} missing).` }, 503);
    }
    if (!vrs.caller_id) return json({ error: "Phone calls aren't set up yet (no ClickBSL caller number in settings)." }, 503);
    if (!call.room_name) return json({ error: "Join the video first, then dial." }, 409);

    await db.from("calls").update({ ...base, dial_status: "dialing", dial_test: false, dial_ref: null }).eq("id", call.id);
    try {
      const sip = await roomSipUri(call.room_name);
      const twiml = `<Response><Dial answerOnBridge="true" timeLimit="14400"><Sip>${esc(sip)}</Sip></Dial></Response>`;
      const cb = `${Deno.env.get("SUPABASE_URL")}/functions/v1/vrs-dial?action=status&call=${call.id}&k=${await sign(call.id)}`;
      const form = new URLSearchParams({ To: number, From: vrs.caller_id, Twiml: twiml, Timeout: String(vrs.ring_seconds ?? 45),
        StatusCallback: cb, StatusCallbackMethod: "POST" });
      for (const e of ["initiated", "ringing", "answered", "completed"]) form.append("StatusCallbackEvent", e);
      const r = await twilio("Calls.json", form);
      await db.from("calls").update({ dial_ref: r.sid }).eq("id", call.id).eq("dial_status", "dialing");
      return json({ ok: true });
    } catch (e) {
      await db.from("calls").update({ dial_status: "failed", dial_error: friendly(String(e)), dial_ended_at: new Date().toISOString() }).eq("id", call.id);
      return json({ error: friendly(String(e)) }, 502);
    }
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});

// ── Twilio status callbacks ──
// deno-lint-ignore no-explicit-any
async function twilioStatus(req: Request, url: URL, db: any) {
  const id = url.searchParams.get("call") ?? "";
  if (!id || url.searchParams.get("k") !== await sign(id)) return new Response("forbidden", { status: 403 });
  const f = new URLSearchParams(await req.text());
  const st = f.get("CallStatus") ?? "";
  const { data: call } = await db.from("calls").select("*").eq("id", id).maybeSingle();
  // Ignore callbacks for an older dial attempt on the same call.
  if (!call || (call.dial_ref && f.get("CallSid") && call.dial_ref !== f.get("CallSid"))) return new Response("ok");
  const now = new Date().toISOString();
  let patch: Record<string, unknown> | null = null;
  if (st === "ringing" || st === "queued" || st === "initiated") { if (call.dial_status === "dialing") patch = { dial_status: "ringing" }; }
  else if (st === "in-progress") { if (["dialing", "ringing"].includes(call.dial_status)) patch = { dial_status: "answered", dial_answered_at: now }; }
  else if (["completed", "busy", "no-answer", "failed", "canceled"].includes(st)) {
    if (LIVE.includes(call.dial_status)) {
      const why = { busy: "The line was busy.", "no-answer": "Nobody answered.", failed: "The call couldn't be connected.", canceled: "The call was cancelled." }[st as "busy"];
      patch = { ...closeLeg(call, why ? "failed" : "ended"), dial_error: why ?? null };
    }
  }
  if (patch) await db.from("calls").update(patch).eq("id", id);
  return new Response("ok");
}

function closeLeg(call: Record<string, any>, status: "ended" | "failed") {
  const now = Date.now();
  const mins = call.dial_answered_at ? Math.max(1, Math.ceil((now - new Date(call.dial_answered_at).getTime()) / 60000)) : null;
  return { dial_status: status, dial_ended_at: new Date(now).toISOString(), phone_minutes: mins };
}

// ── Daily: make sure the room takes SIP dial-in, and return its SIP address ──
async function roomSipUri(room: string): Promise<string> {
  const key = Deno.env.get("DAILY_API_KEY")!;
  const h = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const get = async () => {
    const r = await fetch(`https://api.daily.co/v1/rooms/${room}`, { headers: h });
    const j = await r.json(); if (!r.ok) throw new Error(`Daily: ${JSON.stringify(j)}`);
    return (j?.config?.sip_uri?.endpoint ?? j?.sip_uri?.endpoint ?? (typeof j?.config?.sip_uri === "string" ? j.config.sip_uri : null)) as string | null;
  };
  let sip = await get();
  if (!sip) {
    const r = await fetch(`https://api.daily.co/v1/rooms/${room}`, { method: "POST", headers: h,
      body: JSON.stringify({ properties: { sip: { display_name: "Phone", sip_mode: "dial-in", video: false, num_endpoints: 1 } } }) });
    if (!r.ok) throw new Error(`Daily: ${await r.text()}`);
    for (let i = 0; i < 5 && !sip; i++) { await new Promise((ok) => setTimeout(ok, 800)); sip = await get(); }
  }
  if (!sip) throw new Error("Daily didn't give the room a SIP address");
  return sip.startsWith("sip:") ? sip : `sip:${sip}`;
}

// ── Twilio REST (API key auth) ──
async function twilio(path: string, form: URLSearchParams) {
  const sid = Deno.env.get("TWILIO_ACCOUNT_SID")!;
  const auth = btoa(`${Deno.env.get("TWILIO_API_KEY_SID")}:${Deno.env.get("TWILIO_API_KEY_SECRET")}`);
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/${path}`, {
    method: "POST", headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" }, body: form });
  const j = await r.json();
  if (!r.ok) throw new Error(`Twilio ${j.code ?? r.status}: ${j.message ?? JSON.stringify(j)}`);
  return j;
}
const twilioHangup = (sid: string) => twilio(`Calls/${sid}.json`, new URLSearchParams({ Status: "completed" }));

// Key in the status-callback URL, so only Twilio (which we gave the URL) can move a call's phone status.
async function sign(id: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")! + ":vrs"),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(id)));
  return Array.from(mac.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

function friendly(e: string) {
  if (/21215|21216|geo/i.test(e)) return "Twilio isn't allowed to ring that country or number type. Check Voice geographic permissions in Twilio.";
  if (/21211|21217|invalid.*number/i.test(e)) return "That number isn't valid.";
  if (/21210|21212|caller/i.test(e)) return "ClickBSL's caller number isn't set up in Twilio for calls.";
  return e.replace(/^Error:\s*/, "").slice(0, 200);
}
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function json(b: unknown, status = 200) {
  return new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
}
