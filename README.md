# ClickBSL pages

The five ClickBSL portals that run inside GoHighLevel (ClickBSL sub-account), with live data from Supabase.

| Page | Who | Built file | GHL snippet |
|---|---|---|---|
| Bookings | Lucy, Sabrina (ops) | `pages/bookings.html` | `ghl-snippets/bookings.html` |
| Management | Sarah, admins | `pages/management.html` | `ghl-snippets/management.html` |
| Interpreter portal | Interpreters / CSWs | `pages/interpreter-portal.html` | `ghl-snippets/interpreter-portal.html` |
| Client portal | Clients, bookers | `pages/client-portal.html` | `ghl-snippets/client-portal.html` |
| Organisation portal | Employers, NHS, schools, councils (people with `organisation_id` + `org_admin`) | `pages/organisation-portal.html` | `ghl-snippets/organisation-portal.html` |

## How updates work
1. Each GHL page holds a small **snippet** (from `ghl-snippets/`) in a Custom Code element. It never needs changing.
2. The snippet fetches the matching file in `pages/` from this repo's `main` branch every time the page opens.
3. To change a page: edit `src/` (shared `shell.html` + one JS file per portal), run `python3 build.py`, commit and push. GHL shows the new version within about 5 minutes (GitHub's cache).

Only the Supabase **publishable** key is in these files. That's safe to be public: what each person can see is enforced by row-level security in Supabase.

# Public website (clickbsl.com rebuild)

Source in `site/src`, built by `python3 site/build_site.py`.

| Page | GHL page (Main Website, ClickBSL sub-account) | How it gets there |
|---|---|---|
| Home | `/` | Paste `site/dist/home.html` into one Custom Code element (static, so Google can read it) |
| About | `/team` | Paste `site/dist/team.html` |
| Contact | `/contact` | Paste `site/dist/contact.html` |
| Start here (sign-up) | `/start-here` | Paste `ghl-snippets/start-here.html` once; it loads `pages/start-here.html` live from GitHub |

Sign-ups and contact messages post to the Supabase function `signup-intake` (`supabase/functions/signup-intake`). It creates the person and a pending funding account (mirrored into GHL by `ghl-sync`), upserts the GHL contact with tags (`web-signup`, `signup-home|payg|work|talk`, `plan-*`, `payg-*`, `atw-*`) and adds a note with every answer. AtW documents go to the private `signup-uploads` bucket.

Home and PAYG then hand off to GHL checkout pages (`/checkout-everyday`, `/checkout-freedom`, `/checkout-independent`, `/checkout-payg-15|60|120`), prefilled from the URL. Settings such as plan minutes and checkout paths live at the top of `site/build_site.py`.

Design system: `site/src/site.css`. Ink `#04193F`, blue `#004899`, pink `#E6007E` (accent) / `#C2006A` (pink text and fills behind white text), mist `#F2F5FB`, muted text `#4A5878`. Montserrat. No gradients behind text.
