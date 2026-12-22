// Returns a Daily room URL + meeting token for a participant of an active on-demand call.
// If DAILY_API_KEY isn't set yet, returns { stub: true } so the app shows a test-mode call screen.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const db = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
    const { data: u } = await db.auth.getUser(jwt);
    if (!u?.user) return json({ error: "not signed in" }, 401);
    const { data: me } = await db.from("people").select("id,first_name,last_name,roles").eq("auth_user_id", u.user.id).maybeSingle();
    if (!me) return json({ error: "no profile" }, 403);

    const { call_id } = await req.json();
    const { data: call } = await db.from("calls").select("*").eq("id", call_id).maybeSingle();
    if (!call) return json({ error: "call not found" }, 404);
    const staff = (me.roles ?? []).some((r: string) => ["admin", "ops"].includes(r));
    const isInterpreter = call.interpreter_id === me.id;
    if (!(call.client_id === me.id || isInterpreter || staff)) return json({ error: "not your call" }, 403);
    if (call.status !== "active") return json({ error: `call is ${call.status}` }, 409);

    const key = Deno.env.get("DAILY_API_KEY");
    if (!key) return json({ stub: true, reason: "DAILY_API_KEY not set" });
    const daily = (path: string, body: unknown) =>
      fetch(`https://api.daily.co/v1/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j; });

    const exp = Math.floor(Date.now() / 1000) + 3 * 3600;
    let roomName = call.room_name as string | null;
    let roomUrl = call.room_url as string | null;
    if (!roomName || !roomUrl) {
      const room = await daily("rooms", {
        name: `cbsl-${String(call.id).slice(0, 8)}-${crypto.randomUUID().slice(0, 6)}`,
        privacy: "private",
        properties: { exp, eject_at_room_exp: true, enable_chat: true, max_participants: 4, enable_prejoin_ui: false },
      });
      // Only the first participant's room is kept; if the other side got there first, use theirs.
      const { data: saved } = await db.from("calls").update({ room_name: room.name, room_url: room.url, provider: "daily" })
        .eq("id", call.id).is("room_name", null).select("room_name,room_url");
      if (saved && saved.length) { roomName = room.name; roomUrl = room.url; }
      else {
        const { data: again } = await db.from("calls").select("room_name,room_url").eq("id", call.id).single();
        roomName = again!.room_name; roomUrl = again!.room_url;
      }
    }
    const userName = [me.first_name, me.last_name].filter(Boolean).join(" ") || (isInterpreter ? "Interpreter" : "Client");
    const tok = await daily("meeting-tokens", { properties: { room_name: roomName, user_name: userName, exp, is_owner: isInterpreter || staff } });
    return json({ url: roomUrl, token: tok.token });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});

function json(b: unknown, status = 200) {
  return new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
}
