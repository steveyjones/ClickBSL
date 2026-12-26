// Tests for supabase/functions/read-award-letter/letter.ts. Run: deno test --allow-net tests/award_letter_reader.test.ts
// Made-up letters only: never put a client's letter in this repo.
import { strToU8, zipSync } from "npm:fflate@0.8.2";
import { buildContent, clean, FIELD_KEYS, LetterError, SCHEMA } from "../supabase/functions/read-award-letter/letter.ts";

const eq = (a: unknown, b: unknown) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${JSON.stringify(a)} is not ${JSON.stringify(b)}`); };
const fails = (f: () => unknown, words: RegExp) => { try { f(); } catch (e) { if (e instanceof LetterError && words.test(e.message)) return; throw e; } throw new Error("should have failed"); };
const b64 = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
const p = (t: string) => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;
const docx = (body: string, header = "") => b64(zipSync({ "word/document.xml": strToU8(`<w:document><w:body>${body}</w:body></w:document>`), ...(header ? { "word/header1.xml": strToU8(`<w:hdr>${header}</w:hdr>`) } : {}), "word/media/x.png": new Uint8Array(9) }));
const f = (value: string | null, quote: string | null = null) => ({ value, quote });
const raw = (over: Record<string, unknown> = {}) => ({ is_award_letter: true, notes: [], ...Object.fromEntries(FIELD_KEYS.map((k) => [k, f(null)])), ...over });

Deno.test("goes by what a file is, not its name", () => {
  const c = buildContent([{ name: "a.docx", data: b64(strToU8("%PDF-1.7 made up")) }, { data: b64(new Uint8Array([0xff, 0xd8, 0xff, 1])) }]);
  eq(c.map((x) => x.type), ["document", "image", "text"]); eq(c[1].source.media_type, "image/jpeg");
  fails(() => buildContent([{ name: "a.pdf", data: b64(strToU8("<html>hello</html>")) }]), /can't be read/);
  fails(() => buildContent([]), /Choose the letter/);
  fails(() => buildContent(Array(9).fill({ data: "" })), /more than 8/);
  fails(() => buildContent([{ data: "%%%" }]), /arrive properly/);
});
Deno.test("Word letters: words, tables and header, without deleted text", () => {
  const cell = (t: string) => `<w:tc>${p(t)}</w:tc>`;
  const c = buildContent([{ data: docx(p("Dear Robin Example, your award &amp; what it covers for the coming year is set out below.") + `<w:tbl><w:tr>${cell("Hourly rate")}${cell("£60.00")}</w:tr></w:tbl><w:p><w:del><w:r><w:delText>£45.00</w:delText></w:r></w:del></w:p>`, p("Our reference 123456789")) }]);
  const t = c[0].text; for (const x of ["Our reference 123456789", "award & what", "Hourly rate | £60.00"]) if (!t.includes(x)) throw new Error(`missing ${x}: ${t}`);
  if (t.includes("45.00")) throw new Error("deleted text was read");
  fails(() => buildContent([{ data: docx(p("Hi")) }]), /hardly any text/);
  fails(() => buildContent([{ data: b64(zipSync({ "xl/workbook.xml": strToU8("x") })) }]), /isn't a Word letter/);
});
Deno.test("tidies good values", () => {
  const r = clean(raw({ award_amount: f("£12,480.00", "up to £12,480.00"), start_date: f("2026-04-03", "3 April 2026"), hours_allowed_period: f("week"), atw_adviser_email: f("Pat@Example.GOV.UK") }));
  eq([r.fields.award_amount, r.fields.start_date.value, r.fields.hours_allowed_period.value, r.fields.atw_adviser_email.value], [{ value: 12480, quote: "up to £12,480.00" }, "2026-04-03", "week", "pat@example.gov.uk"]); eq(r.notes, []);
});
Deno.test("drops what doesn't fit and says so", () => {
  const r = clean(raw({ end_date: f("2026-02-30", "x"), hourly_rate: f("sixty"), award_amount: f("-5"), hours_allowed_period: f("fortnight") }));
  eq([r.fields.end_date, r.fields.hourly_rate.value, r.fields.award_amount.value, r.fields.hours_allowed_period.value], [{ value: null, quote: "" }, null, null, null]); eq(r.notes.length, 4);
});
Deno.test("National Insurance numbers never come back", () => {
  const r = clean(raw({ atw_reference: f("QQ 12 34 56 C".replace("QQ", "AB"), "NI number AB123456C"), client_name: f("Robin Example", "Robin Example AB 12 34 56 C"), notes: ["Shows AB123456C"] }));
  if (/AB ?12/.test(JSON.stringify(r))) throw new Error(JSON.stringify(r)); eq(r.fields.atw_reference.value, null); eq(r.fields.client_name.value, "Robin Example");
});
Deno.test("the schema asks for every field", () => eq((SCHEMA.required as string[]).length, FIELD_KEYS.length + 2));
