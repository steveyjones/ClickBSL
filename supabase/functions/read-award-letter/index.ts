// read-award-letter: Finance > Access to Work > Read award letter.
// Takes an award letter (PDF, Word .docx, or photos of its pages), asks Claude to pick out the award's details, and returns them
// as suggestions. It saves nothing: a person checks each value and public.save_award_letter stores what they confirm.
// The letter isn't kept here or logged. National Insurance numbers are never asked for, and are removed if they turn up in a quote.
// Needs the secret ANTHROPIC_API_KEY. Until it's set, returns { stub: true } so the page can say the reader isn't switched on.
import { createClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk@1.25.0";
import { buildContent, clean, LetterError, SCHEMA, SYSTEM } from "./letter.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    // signed in as finance, with the authenticator step done: the same test the database uses
    const asUser = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
      auth: { persistSession: false },
    });
    const { data: ok, error: gate } = await asUser.rpc("can_read_award_letters");
    if (gate || ok !== true) return json({ error: "Finance only" }, 403);

    const key = Deno.env.get("ANTHROPIC_API_KEY");
    if (!key) return json({ stub: true, reason: "ANTHROPIC_API_KEY not set" });
    const body = await req.json();
    if (body.check) return json({ ready: true });

    const content = buildContent(body.files);
    const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 65_000 });
    const res = await client.beta.messages.create({
      model: "claude-opus-5-6",
      max_tokens: 8000,
      system: SYSTEM,
      messages: [{ role: "user", content }],
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (res.stop_reason !== "end_turn") {
      console.error("read-award-letter stopped", res.stop_reason);
      return json({ error: "The letter couldn't be read this time. Try again, or type the details in." }, 502);
    }
    const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    return json({ letter: clean(JSON.parse(text)) });
  } catch (e) {
    if (e instanceof LetterError) return json({ error: e.message }, 400);
    // only the kind of error is logged, never the letter or what was read from it
    const status = e instanceof Anthropic.APIError ? e.status : undefined;
    console.error("read-award-letter failed", (e as Error)?.name, status ?? "");
    if (status === 401 || status === 403) return json({ error: "The AI key isn't being accepted. Ask Steve to check it." }, 502);
    if (status === 429 || status === 529) return json({ error: "The reader is busy. Wait a minute and try again." }, 503);
    if (status === 400) return json({ error: "The reader couldn't take that file, or the AI account is out of credit. Try a PDF or a clear photo; if that fails, tell Steve." }, 502);
    return json({ error: "The letter couldn't be read this time. Try again, or type the details in." }, 502);
  }
});

function json(b: unknown, status = 200) {
  return new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
}
