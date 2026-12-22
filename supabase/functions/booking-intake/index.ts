// Closed 22 Dec 2026 (privacy audit): it wrote people and bookings for anyone with the public key and nothing used it.
// Website bookings go through signup-intake.
Deno.serve(() => new Response(JSON.stringify({ ok: false, error: "This form has closed. Please book at clickbsl.com." }), { status: 410, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } }));
