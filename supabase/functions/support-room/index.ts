// support-room: a Daily video room for a live BSL support call (Help & support in the client portal and app).
// The client who asked, and the staff member who answered, each get a meeting token.
// If DAILY_API_KEY isn't set yet, returns { stub: true } so the portal and app show a test-mode screen.
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const jwt = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
    const { data: u } = await db.auth.getUser(jwt);
    if (!u?.user) return json({ error: "not signed in" }, 401);
    const { data: me } = await db.from("people").select("id,first_name,last_name,roles").eq("auth_user_id", u.user.id).maybeSingle();
    if (!me) return json({ error: "no profile" }, 403);

    const { request_id } = await req.json();
    const { data: r } = await db.from("support_requests").select("*").eq("id", request_id).maybeSingle();
    if (!r || r.kind !== "live_call") return json({ error: "call not found" }, 404);
    const staff = (me.roles ?? []).some((x: string) => ["admin", "ops", "finance"].includes(x));
    const isClient = r.person_id === me.id;
    if (!isClient && !(staff && r.handled_by === me.id)) return json({ error: "not your call" }, 403);
    if (r.status !== "answered") return json({ error: r.status === "waiting" ? "not answered yet" : `call is ${r.status}` }, 409);

    const key = Deno.env.get("DAILY_API_KEY");
    if (!key) return json({ stub: true, reason: "DAILY_API_KEY not set" });
    const daily = (path: string, body: unknown) =>
      fetch(`https://api.daily.co/v1/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }).then(async (res) => { const j = await res.json(); if (!res.ok) throw new Error(JSON.stringify(j)); return j; });

    const exp = Math.floor(Date.now() / 1000) + 2 * 3600;
    let roomName = r.room_name as string | null;
    let roomUrl = r.room_url as string | null;
    if (!roomName || !roomUrl) {
      const room = await daily("rooms", {
        name: `cbsl-help-${String(r.id).slice(0, 8)}-${crypto.randomUUID().slice(0, 6)}`,
        privacy: "private",
        properties: { exp, eject_at_room_exp: true, enable_chat: true, max_participants: 3, enable_prejoin_ui: false },
      });
      // whoever gets here first creates the room; the other side uses it
      const { data: saved } = await db.from("support_requests").update({ room_name: room.name, room_url: room.url })
        .eq("id", r.id).is("room_name", null).select("room_name,room_url");
      if (saved && saved.length) { roomName = room.name; roomUrl = room.url; }
      else {
        const { data: again } = await db.from("support_requests").select("room_name,room_url").eq("id", r.id).single();
        roomName = again!.room_name; roomUrl = again!.room_url;
      }
    }
    const userName = [me.first_name, me.last_name].filter(Boolean).join(" ") || (isClient ? "Client" : "ClickBSL team");
    const tok = await daily("meeting-tokens", { properties: { room_name: roomName, user_name: isClient ? userName : `${me.first_name || "ClickBSL"} (ClickBSL)`, exp, is_owner: !isClient } });
    return json({ url: roomUrl, token: tok.token });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});

function json(b: unknown, status = 200) {
  return new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
}
