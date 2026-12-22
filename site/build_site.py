"""Builds the ClickBSL public website from site/src.
Run: python3 site/build_site.py   then commit and push.

Output
- site/dist/<page>.html + pages/<page>.html  content pages (Home, Team, Contact, Organisations, Interpreters); CRM loads pages/<page>.html live via ghl-snippets/<page>.html.
                            Pasted as full HTML so search engines can read it. Re-paste after changes.
- pages/start-here.html      the sign-up flow, loaded live from GitHub by
- ghl-snippets/start-here.html  the loader you paste once into the CRM /start-here page.
"""
import pathlib, re, sys, json, html as H
ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / 'site/src'
REPO = 'steveyjones/ClickBSL'
CDN = f'https://cdn.jsdelivr.net/gh/{REPO}@main/assets/brand'
MEDIA = 'https://images.leadconnectorhq.com/image/f_webp/q_80/r_{w}/u_https://assets.cdn.filesafe.space/jWVYkhK8m7JctGKdVpG4/media/{f}'

V = {
  'LOGO': f'{CDN}/clickbsl-logo-800.png',
  'LOGO_WHITE': f'{CDN}/clickbsl-logo-white-800.png',
  'IC_CALL_W': f'{CDN}/icons/call-white.svg', 'IC_MEET_W': f'{CDN}/icons/meet-white.svg',
  'IC_RW_W': f'{CDN}/icons/read-write-white.svg', 'IC_TECH_W': f'{CDN}/icons/tech-white.svg',
  'IMG_HERO': MEDIA.format(w=1600, f='697c999266e7ca809123d284.png'),
  'IMG_WORK': MEDIA.format(w=900, f='69b83a953e6072001442bd63.png'),
  'IMG_APRIL': MEDIA.format(w=400, f='693806f5578cc77e03add119.jpg'),
  'IMG_LUCY': MEDIA.format(w=400, f='69c2b08ff383741d60f41d7d.png'),
  'IMG_HELEN': MEDIA.format(w=400, f='69a57ad0b617a729f68184f5.png'),
  'IMG_JEEVI': MEDIA.format(w=400, f='69bbedaf9c400ecb3a956201.jpeg'),
  'START': '/start-here',
  'REPO': REPO,
  'SIGNUP_ENDPOINT': 'https://wkfdcfxutaqmapbdqrpg.supabase.co/functions/v1/signup-intake',
  'SUPABASE_URL': 'https://wkfdcfxutaqmapbdqrpg.supabase.co',
  'SUPABASE_ANON': 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndrZmRjZnh1dGFxbWFwYmRxcnBnIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYxNDI1NjAsImV4cCI6MjExMTcxODU2MH0.GY_4EiSAVpG-Zuuh7NysvPjDkNr-S1tPS9HPdQI5m8Q',
  # The new booking form and portals live in the sub-account's "Booking Page Demo" website.
  # These paths work once that website is attached to the same domain as this site.
  'BOOKING_FORM': '/start-here',  # merged Get started flow (2 Dec); /external-booking-form shows the same flow full screen
  'ORG_PORTAL': '/organisation-portal',
  'LSP_PORTAL': '/interpreter',
  'LSP_DEMO': '/interpreter-demo',  # CRM page holding ghl-snippets/interpreter-demo.html (sample data, no sign-in)
  # My Bookings, where clients log in. Full preview address until the site has its domain; then change it to '/client-portal'.
  'CLIENT_PORTAL': 'https://pages.clickbsl.com/preview/rBuS0uHEdkuNoycFWSIb',
  'FEEDBACK': 'https://connect.positivesigns.uk/widget/survey/tGMcwoUjkKtJHBfKcgHu',
  # CRM checkout pages (Main Website). Leave a value as '' to stop at a thank-you screen instead.
  # Only checkout-everyday exists so far. Fill in the others once their CRM pages are built (needs Stripe); until then those routes end on a thank-you screen.
  'CO_EVERYDAY': '/checkout-everyday', 'CO_FREEDOM': '', 'CO_INDEPENDENT': '',
  'CO_PAYG15': '', 'CO_PAYG60': '', 'CO_PAYG120': '',
  # Minutes a month per Home plan: NOT YET CONFIRMED. Fill in numbers (e.g. '120') and rebuild.
  'MIN_EVERYDAY': '', 'MIN_FREEDOM': '', 'MIN_INDEPENDENT': '',
}
FONTS = ('<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
         '<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@500;600;700;800&display=swap" rel="stylesheet">')
GHL_RESET = ('/* undo CRM section/row/column spacing and width limits around this element */'
             ':is(section,.c-section,.c-row,.c-column,.c-wrapper,.c-custom-code,.inner,.vertical,.horizontal,.container,.fullSection,.c-element):has(#cbsite,#cbsite-mount)'
             '{padding:0!important;margin:0!important;max-width:none!important;width:100%!important;overflow:visible!important}'
             'body:has(#cbsite,#cbsite-mount){margin:0;overflow-x:clip}')

css = (SRC / 'site.css').read_text()
partials = (SRC / 'partials.html').read_text()
def part(name):
    return re.search(rf'<!--{name}-->(.*?)<!--/{name}-->', partials, re.S).group(1).strip()

def fill(html, page):
    nav = {'NAV_HOW': '', 'NAV_TECH': '', 'NAV_TEAM': '', 'NAV_CONTACT': ''}
    nav.update({'NAV_ORG': '', 'NAV_LSP': ''})
    key = {'team': 'NAV_TEAM', 'contact': 'NAV_CONTACT', 'organisations': 'NAV_ORG', 'interpreters': 'NAV_LSP'}.get(page)
    if key: nav[key] = ' aria-current="page"'
    html = html.replace('{{HEADER}}', part('HEADER')).replace('{{FOOTER}}', part('FOOTER')).replace('{{FORM_JS}}', (SRC / 'form.js').read_text())
    m = re.search(r'\{\{DEMO:([a-z]*):([a-z]*):([^}]*)\}\}', html)
    if m:
        role, tab, title = m.groups()
        html = html.replace(m.group(0), demo_section(role, tab, title or 'Try the ClickBSL app')) + '\n' + app_demo_js()
    for k, val in {**V, **nav}.items():
        html = html.replace('{{' + k + '}}', val)
    left = sorted(set(re.findall(r'\{\{[A-Z0-9_]+\}\}', html)))
    if left: sys.exit(f'{page}: unfilled {left}')
    return html

def faq_schema(page_html):
    qa = re.findall(r'<summary>(.*?)</summary><div class="a">(.*?)</div></details>', page_html, re.S)
    clean = lambda t: H.unescape(re.sub(r'<[^>]+>', '', t)).strip()
    data = {'@context': 'https://schema.org', '@type': 'FAQPage', 'mainEntity': [
        {'@type': 'Question', 'name': clean(q), 'acceptedAnswer': {'@type': 'Answer', 'text': clean(a)}} for q, a in qa]}
    return '<script type="application/ld+json">' + json.dumps(data, ensure_ascii=False) + '</script>\n'

def app_demo_js():
    """Turns pages/app-demo.html (the ClickBSL app preview) into a self-contained component.
    The phone runs inside a shadow root so its styles and the site's never touch."""
    src = (ROOT / 'pages/app-demo.html').read_text()
    css = re.search(r'<style>(.*?)</style>', src, re.S).group(1)
    css = re.sub(r':root\[data-theme=[a-z]+\]\{[^}]*\}', '', css)
    css = re.sub(r'light-dark\(([^,]+),[^)]+\)', r'\1', css)
    css = css.replace(':root{color-scheme:light dark;', ':host{display:block;color-scheme:light;font:16px/1.55 Montserrat,system-ui,sans-serif;color:#04193f;')
    css = re.sub(r'(^|\n)body\{[^}]*\}', r'\1', css)
    css += '.ph{height:720px;box-shadow:0 30px 60px -20px rgba(4,25,63,.45),inset 0 0 0 2px #2a3550}@media(max-width:420px){.ph{height:680px}}'
    js = re.findall(r'<script>\s*\{(.*)\}\s*</script>', src, re.S)[-1]
    reps = [
        ("const S={role:'client',tab:'home',signed:false", "const S={role:'client',tab:'home',signed:true"),
        ("document.getElementById('scr')", "R.getElementById('scr')"),
        ("document.querySelectorAll('#roles button').forEach(x=>x.classList.toggle('on',x.dataset.role===r));",
         "document.querySelectorAll('#cbapp-roles button').forEach(x=>x.setAttribute('aria-pressed',String(x.dataset.role===r)));CTA(r);"),
        ("document.getElementById('tips')", "document.getElementById('cbapp-tips')"),
        ("document.getElementById('roles')", "document.getElementById('cbapp-roles')"),
        ("setRole('client');", "setRole(H.dataset.role||'client');if(H.dataset.tab){S.tab=H.dataset.tab;draw()}"),
    ]
    for a, b in reps:
        if a not in js: sys.exit('app-demo changed; update app_demo_js(): ' + a[:60])
        js = js.replace(a, b)
    return ('<script>(function(){var H=document.getElementById("cbapp");if(!H||!H.attachShadow)return;'
            'var R=H.attachShadow({mode:"open"});R.innerHTML="<style>"+' + json.dumps(css) + '+"</style><div class=\\"ph\\"><div class=\\"scr\\" id=\\"scr\\"></div></div>";'
            'var CTAS=' + json.dumps({
                'client': [['Get started', V['START']], ['How it works', '/#modes']],
                'interp': [['Join as an interpreter', '/interpreters#apply'], ['Try the interpreter dashboard', V['LSP_DEMO']]]}) + ';'
            'function CTA(r){var c=document.getElementById("cbapp-cta");if(!c)return;c.innerHTML=(CTAS[r]||[]).map(function(x,i){return \'<a class="btn \'+(i?"btn-outline":"btn-primary")+\'" href="\'+x[1]+\'">\'+x[0]+"</a>"}).join("")}'
            + '\n' + js + '\n})();</script>')

def demo_section(role='client', tab='', title='Try the ClickBSL app', lead='One app and one sign-in for Deaf people and interpreters. Pick a view and tap around the phone.', mist=True):
    pressed = lambda r: 'true' if r == role else 'false'
    return f'''<section class="sec{' mist' if mist else ''}" id="try-the-app" aria-labelledby="demo-h">
  <div class="wrap demo">
    <div>
      <h2 id="demo-h">{title}</h2>
      <p class="lead" style="margin:16px 0 26px">{lead}</p>
      <div class="role-switch" id="cbapp-roles" role="group" aria-label="Choose a view of the app">
        <button type="button" data-role="client" aria-pressed="{pressed('client')}">Deaf person</button>
        <button type="button" data-role="interp" aria-pressed="{pressed('interp')}">Interpreter</button>
      </div>
      <ul class="help-list" id="cbapp-tips" aria-live="polite"></ul>
      <div class="btn-row" id="cbapp-cta"></div>
      <p class="hint" style="margin-top:22px">A demo with sample data. Nothing you do here books anything or sends a message.</p>
    </div>
    <div id="cbapp" data-role="{role}" data-tab="{tab}" aria-label="Interactive preview of the ClickBSL app"></div>
  </div>
</section>'''

def bundle(page, body):
    return f'{FONTS}\n<style>{GHL_RESET}\n{css}</style>\n<div id="cbsite">\n{body}\n</div>\n'

out = ROOT / 'site/dist'; out.mkdir(parents=True, exist_ok=True)
for page in ['home', 'team', 'contact', 'organisations', 'interpreters']:
    html = bundle(page, fill((SRC / f'{page}.html').read_text(), page))
    if page == 'home':
        html += faq_schema(html)
    (out / f'{page}.html').write_text(html)
    print(f'built site/dist/{page}.html  {len(html)//1024} KB')

# interpreter / CSW application flow, loaded live into the Interpreters page (#apply)
(ROOT / 'pages/lsp-apply.html').write_text(fill((SRC / 'apply.html').read_text(), 'apply'))
print('built pages/lsp-apply.html')

# sign-up flow: header + flow + footer, served live from GitHub
flow = (SRC / 'start.html').read_text()
start = fill(part('HEADER') + '\n' + flow.replace('{{FLOW_CLASS}}', '') + '\n' + part('FOOTER'), 'start')
(ROOT / 'pages/start-here.html').write_text(bundle('start', start))
# same flow, full screen, for the Booking Page Demo website (/external-booking-form). Carries the preview link map only.
linkmap = re.search(r'<script>/\* Preview link map.*?</script>', part('HEADER'), re.S).group(0)
book = fill(linkmap + '\n' + flow.replace('{{FLOW_CLASS}}', 'fs'), 'book')
(ROOT / 'pages/book.html').write_text(bundle('book', book))
LOADER = (ROOT / 'build.py').read_text().split("LOADER = '''", 1)[1].split("'''", 1)[0]
loader = (LOADER
          .format(title='Start here (sign-up flow)', repo=REPO, slug='start-here')
          .replace('id="cbsl-mount"', 'id="cbsite-mount"').replace("getElementById('cbsl-mount')", "getElementById('cbsite-mount')"))
(ROOT / 'ghl-snippets/start-here.html').write_text(loader)
(ROOT / 'ghl-snippets/book.html').write_text(LOADER.format(title='Get started / booking (full screen)', repo=REPO, slug='book')
          .replace('id="cbsl-mount"', 'id="cbsite-mount"').replace("getElementById('cbsl-mount')", "getElementById('cbsite-mount')"))
print('built pages/start-here.html and ghl-snippets/start-here.html')

# Content pages are loaded live from GitHub too (Steve, 2 Dec): paste each loader once, then every push updates the page.
SITE_LOADER = """<!-- ClickBSL {title}: paste once into the page's CRM Custom Code element. It always loads the latest version from GitHub (pages/{slug}.html). -->
<div id="cbsite-mount"><div style="font-family:Montserrat,system-ui,sans-serif;padding:60px 24px;color:#04193f;text-align:center">Loading…</div></div>
<script>
(async function () {{
  var mount = document.getElementById('cbsite-mount');
  try {{
    var res = await fetch('https://raw.githubusercontent.com/{repo}/main/pages/{slug}.html?v=' + Date.now(), {{ cache: 'no-store' }});
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var tpl = document.createElement('template');
    tpl.innerHTML = await res.text();
    var scripts = Array.from(tpl.content.querySelectorAll('script'));
    scripts.forEach(function (s) {{ s.remove(); }});
    mount.innerHTML = '';
    mount.appendChild(tpl.content);
    for (var i = 0; i < scripts.length; i++) {{
      await new Promise(function (done, fail) {{
        var s = document.createElement('script'), o = scripts[i];
        if (o.type) s.type = o.type;
        if (o.src) {{ s.src = o.src; s.onload = done; s.onerror = fail; }} else {{ s.textContent = o.textContent; }}
        document.body.appendChild(s);
        if (!o.src) done();
      }});
    }}
    if (location.hash.length > 1) {{ var t = document.getElementById(location.hash.slice(1)); if (t) setTimeout(function () {{ t.scrollIntoView(); }}, 50); }}
  }} catch (e) {{
    mount.innerHTML = '<div style="font-family:system-ui;padding:40px;color:#9b1f1f">Sorry, this page could not load. Please refresh. (' + e.message + ')</div>';
  }}
}})();
</script>
"""
for page in ['home', 'team', 'contact', 'organisations', 'interpreters']:
    (ROOT / f'pages/{page}.html').write_text((out / f'{page}.html').read_text())
    (ROOT / f'ghl-snippets/{page}.html').write_text(SITE_LOADER.format(title=page.title() + ' page', repo=REPO, slug=page))
print('built pages/<content page>.html and ghl-snippets loaders')
