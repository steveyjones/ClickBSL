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
