// Sends a push alert to every online interpreter when a client asks for an on-demand interpreter.
// Called by the calls_alert trigger with { id }. Re-reads the call so the caller can't inject content.
import { createClient } from "npm:@supabase/supabase-js@2";

const MODES: Record<string, string> = { call: "phone call", meet: "face-to-face meeting", read_write: "read/write", tech: "tech support" };

Deno.serve(async (req) => {
  try {
    const { id } = await req.json();
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: call } = await db.from("calls").select("id,status,mode,client_name").eq("id", id).maybeSingle();
    if (!call || call.status !== "waiting") return json({ skipped: true });
    const { data: online } = await db.from("people").select("id").contains("roles", ["interpreter"]).eq("on_demand_online", true);
    const ids = (online ?? []).map((p) => p.id);
    if (!ids.length) return json({ sent: 0, reason: "nobody online" });
    const { data: tokens } = await db.from("push_tokens").select("token").in("person_id", ids);
    const messages = (tokens ?? []).map((t) => ({
      to: t.token,
      title: "Incoming ClickBSL call",
      body: `${call.client_name || "A client"} needs an interpreter for a ${MODES[call.mode] ?? "call"}`,
      data: { callId: call.id, kind: "incoming_call" },
      sound: "default",
      priority: "high",
      channelId: "calls",
    }));
    if (!messages.length) return json({ sent: 0, reason: "no devices" });
    const r = await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(messages),
    });
    return json({ sent: messages.length, status: r.status });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});

function json(b: unknown, status = 200) {
  return new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
}
