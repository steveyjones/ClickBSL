# ClickBSL pages

The five ClickBSL portals that run inside GoHighLevel (ClickBSL sub-account), with live data from Supabase.

| Page | Who | Built file | CRM snippet |
|---|---|---|---|
| Bookings | Lucy, Sabrina (ops) | `pages/bookings.html` | `ghl-snippets/bookings.html` |
| Management | Sarah, admins | `pages/management.html` | `ghl-snippets/management.html` |
| Interpreter portal | Interpreters / CSWs | `pages/interpreter-portal.html` | `ghl-snippets/interpreter-portal.html` |
| Client portal | Clients, bookers | `pages/client-portal.html` | `ghl-snippets/client-portal.html` |
| Organisation portal | Employers, NHS, schools, councils (people with `organisation_id` + `org_admin`) | `pages/organisation-portal.html` | `ghl-snippets/organisation-portal.html` |
| Interpreter guides (bookings, timesheets, the app) | Interpreters, CSWs, note-takers | `pages/interpreter-guide-*.html` (no client charges or margin; content in `src/guides/worker_content.py`) | none: open from the Interpreter dashboard with `?guide=bookings`, `timesheets` or `app` |
| Interpreter portal demo | Anyone (website visitors) | `pages/interpreter-demo.html` | `ghl-snippets/interpreter-demo.html` |

## How updates work
1. Each CRM page holds a small **snippet** (from `ghl-snippets/`) in a Custom Code element. It never needs changing.
2. The snippet fetches the matching file in `pages/` from this repo's `main` branch every time the page opens.
3. To change a page: edit `src/` (shared `shell.html` + one JS file per portal), run `python3 build.py`, commit and push. CRM shows the new version within about 5 minutes (GitHub's cache).

The interpreter portal demo is the real interpreter portal with sample data and no sign-in: `build.py` adds `src/lsp-demo.js` after `src/lsp.js` and swaps the Supabase client for a stub, so nothing is saved or sent. The website's app preview links to it from the Interpreter view (`/interpreter-demo`).

Only the Supabase **publishable** key is in these files. That's safe to be public: what each person can see is enforced by row-level security in Supabase.

## Help & support and feedback
Clients (client portal card, organisation portal tab, app Help tab) pick a topic, then start a live BSL video call with whoever on the team is online for that topic, send a BSL video, or write. Past bookings take a star rating, comment and optional BSL video. Staff go online and answer from the Bookings page. Tables `support_requests` / `support_agents`, private bucket `bsl-videos`, function `support-room` (Daily), setting `app_settings.support`. See `supabase/migrations/client_support.sql` and the guide `pages/guide-support.html`.

## Entering an award letter
Finance → Access to Work → **Enter award letter**. The person types in what the letter says, with the letter beside the boxes, and `save_award_letter` (`supabase/migrations/award_letter_reader.sql`) updates the award or adds a new one for a renewal. If they add the letter, the page keeps it in **Letters** on that award (see below), photos as JPGs. No AI is used: an AI reader was built and removed in December 2026, because it saved little typing for the privacy work it needed. Tests: `tests/award_letter_reader.sql`.

## Award letters
Finance → Access to Work → Awards → **Letters**. Private bucket `award-letters`, tables `award_letters` and `award_letter_log`, all in `supabase/migrations/award_letters.sql`. Finance and admin roles only. A file can be fetched only within two minutes of `open_award_letter` recording who opened it, so don't add a storage read policy that skips it. Not sent to the CRM. Test with made-up letters only: this repo is public. Tests: `tests/award_letters.sql`.

## Xero check
The Finance dashboard is the master for invoice status; the CRM passes changes on to Xero. `supabase/functions/xero-check` compares the two every morning (read only) and emails finance if anything differs. Setup is in `supabase/migrations/xero_daily_check.sql` plus the secrets `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET`.

# Public website (clickbsl.com rebuild)

Source in `site/src`, built by `python3 site/build_site.py`.

| Page | CRM page (Main Website, ClickBSL sub-account) | How it gets there |
|---|---|---|
| Home | `/` | Paste `site/dist/home.html` into one Custom Code element (static, so Google can read it) |
| About | `/team` | Paste `site/dist/team.html` |
| Contact | `/contact` | Paste `site/dist/contact.html` |
| Organisations | `/organisations` | Paste `site/dist/organisations.html` (enquiry form → `signup-intake` route `org`) |
| Interpreters | `/interpreters` | Paste `site/dist/interpreters.html` (application form → route `lsp`) |
| Start here (sign-up) | `/start-here` | Paste `ghl-snippets/start-here.html` once; it loads `pages/start-here.html` live from GitHub |

Sign-ups and contact messages post to the Supabase function `signup-intake` (`supabase/functions/signup-intake`). It creates the person and a pending funding account (mirrored into CRM by `ghl-sync`), upserts the CRM contact with tags (`web-signup`, `signup-home|payg|work|talk`, `plan-*`, `payg-*`, `atw-*`) and adds a note with every answer. AtW documents go to the private `signup-uploads` bucket.

Home and PAYG then hand off to CRM checkout pages (`/checkout-everyday`, `/checkout-freedom`, `/checkout-independent`, `/checkout-payg-15|60|120`), prefilled from the URL. Settings such as plan minutes and checkout paths live at the top of `site/build_site.py`.

Design system: `site/src/site.css`. Ink `#04193F`, blue `#004899`, pink `#E6007E` (accent) / `#C2006A` (pink text and fills behind white text), mist `#F2F5FB`, muted text `#4A5878`. Montserrat. No gradients behind text.

The interactive app preview (`pages/app-demo.html`, also the CRM /app--demo page) is built into Home, Organisations and Interpreters as a shadow-DOM component by `app_demo_js()` in `site/build_site.py`. Edit the app preview once and rebuild; the site picks it up. If the build stops with "app-demo changed", update the replacement list in `app_demo_js()`.
