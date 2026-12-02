"""Builds the portal pages from src/ (shared shell + one JS file per portal).
Run: python3 build.py   then commit and push. CRM pages load the built files live from GitHub."""
import json, pathlib
ROOT = pathlib.Path(__file__).parent
REPO = 'steveyjones/ClickBSL'
shell = (ROOT / 'src/shell.html').read_text()
PAGES = [
    ('ops', 'ClickBSL Bookings', ['ops', 'admin', 'finance'], 'bookings'),
    ('mgmt', 'ClickBSL Management', ['admin', 'ops', 'finance'], 'management'),
    ('lsp', 'ClickBSL Interpreter Portal', ['interpreter', 'admin', 'ops', 'finance'], 'interpreter-portal'),
    ('client', 'ClickBSL My Bookings', ['client', 'booker', 'admin', 'ops', 'finance'], 'client-portal'),
    ('org', 'ClickBSL Organisation Portal', ['booker', 'admin', 'ops', 'finance'], 'organisation-portal'),
    ('finance', 'ClickBSL Finance', ['finance', 'admin'], 'finance'),
]
LOADER = '''<!-- ClickBSL {title}: paste once into a CRM Custom Code element. It always loads the latest version from GitHub. -->
<div id="cbsl-mount"><div style="font-family:Montserrat,system-ui,sans-serif;padding:40px;color:#04193f">Loading…</div></div>
<script>
(async function () {{
  var url = 'https://raw.githubusercontent.com/{repo}/main/pages/{slug}.html?v=' + Date.now();
  var mount = document.getElementById('cbsl-mount');
  try {{
    var res = await fetch(url, {{ cache: 'no-store' }});
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var tpl = document.createElement('template');
    tpl.innerHTML = await res.text();
    var scripts = Array.from(tpl.content.querySelectorAll('script'));
    scripts.forEach(function (s) {{ s.remove(); }});
    mount.innerHTML = '';
    mount.appendChild(tpl.content);
    for (var i = 0; i < scripts.length; i++) {{
      await new Promise(function (done, fail) {{
        var s = document.createElement('script');
        if (scripts[i].src) {{ s.src = scripts[i].src; s.onload = done; s.onerror = fail; }}
        else {{ s.textContent = scripts[i].textContent; }}
        document.body.appendChild(s);
        if (!scripts[i].src) done();
      }});
    }}
  }} catch (e) {{
    mount.innerHTML = '<div style="font-family:system-ui;padding:40px;color:#9b1f1f">Sorry, this page could not load. Please refresh. (' + e.message + ')</div>';
  }}
}})();
</script>
'''
(ROOT / 'pages').mkdir(exist_ok=True)
for key, title, roles, slug in PAGES:
    html = (shell.replace('__PORTAL_JS__', (ROOT / f'src/{key}.js').read_text())
                 .replace('__PORTAL__', key).replace('__TITLE__', title).replace('__ROLES__', json.dumps(roles)))
    (ROOT / f'pages/{slug}.html').write_text(html)
    (ROOT / f'ghl-snippets/{slug}.html').write_text(LOADER.format(title=title, repo=REPO, slug=slug))
    print('built', slug)
