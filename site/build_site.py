"""Builds the ClickBSL public website from site/src.
Run: python3 site/build_site.py   then commit and push.

Output
- site/dist/<page>.html     paste-ready code for a GHL Custom Code element (content pages: Home, Team, Contact).
                            Pasted as full HTML so search engines can read it. Re-paste after changes.
- pages/start-here.html      the sign-up flow, loaded live from GitHub by
- ghl-snippets/start-here.html  the loader you paste once into the GHL /start-here page.
"""
import pathlib, re, sys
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
  'IMG_HERO': MEDIA.format(w=900, f='2f7d9018-b23e-41aa-b715-4290434149e1.png'),
  'IMG_WORK': MEDIA.format(w=900, f='69b83a953e6072001442bd63.png'),
  'IMG_APRIL': MEDIA.format(w=400, f='693806f5578cc77e03add119.jpg'),
  'IMG_LUCY': MEDIA.format(w=400, f='69c2b08ff383741d60f41d7d.png'),
  'IMG_HELEN': MEDIA.format(w=400, f='69a57ad0b617a729f68184f5.png'),
  'IMG_JEEVI': MEDIA.format(w=400, f='69bbedaf9c400ecb3a956201.jpeg'),
  'START': '/start-here',
  'SIGNUP_ENDPOINT': 'https://wkfdcfxutaqmapbdqrpg.supabase.co/functions/v1/signup-intake',
  'BOOKING_FORM': 'https://connect.positivesigns.uk/widget/survey/DNyXY3VeL2fV98coGYVD',
  'FEEDBACK': 'https://connect.positivesigns.uk/widget/survey/tGMcwoUjkKtJHBfKcgHu',
  # GHL checkout pages (Main Website). Leave a value as '' to stop at a thank-you screen instead.
  'CO_EVERYDAY': '/checkout-everyday', 'CO_FREEDOM': '/checkout-freedom', 'CO_INDEPENDENT': '/checkout-independent',
  'CO_PAYG15': '/checkout-payg-15', 'CO_PAYG60': '/checkout-payg-60', 'CO_PAYG120': '/checkout-payg-120',
  # Minutes a month per Home plan: NOT YET CONFIRMED. Fill in numbers (e.g. '120') and rebuild.
  'MIN_EVERYDAY': '', 'MIN_FREEDOM': '', 'MIN_INDEPENDENT': '',
}
FONTS = ('<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>'
         '<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@500;600;700;800&display=swap" rel="stylesheet">')
GHL_RESET = ('/* undo GHL section/row/column spacing and width limits around this element */'
             ':is(section,.c-section,.c-row,.c-column,.c-wrapper,.c-custom-code,.inner,.vertical,.horizontal,.container,.fullSection,.c-element):has(#cbsite,#cbsite-mount)'
             '{padding:0!important;margin:0!important;max-width:none!important;width:100%!important;overflow:visible!important}'
             'body:has(#cbsite,#cbsite-mount){margin:0;overflow-x:clip}')

css = (SRC / 'site.css').read_text()
partials = (SRC / 'partials.html').read_text()
def part(name):
    return re.search(rf'<!--{name}-->(.*?)<!--/{name}-->', partials, re.S).group(1).strip()

def fill(html, page):
    nav = {'NAV_HOW': '', 'NAV_TECH': '', 'NAV_TEAM': '', 'NAV_CONTACT': ''}
    key = {'team': 'NAV_TEAM', 'contact': 'NAV_CONTACT'}.get(page)
    if key: nav[key] = ' aria-current="page"'
    html = html.replace('{{HEADER}}', part('HEADER')).replace('{{FOOTER}}', part('FOOTER'))
    for k, val in {**V, **nav}.items():
        html = html.replace('{{' + k + '}}', val)
    left = sorted(set(re.findall(r'\{\{[A-Z0-9_]+\}\}', html)))
    if left: sys.exit(f'{page}: unfilled {left}')
    return html

import json, html as H
def faq_schema(page_html):
    qa = re.findall(r'<summary>(.*?)</summary><div class="a">(.*?)</div></details>', page_html, re.S)
    clean = lambda t: H.unescape(re.sub(r'<[^>]+>', '', t)).strip()
    data = {'@context': 'https://schema.org', '@type': 'FAQPage', 'mainEntity': [
        {'@type': 'Question', 'name': clean(q), 'acceptedAnswer': {'@type': 'Answer', 'text': clean(a)}} for q, a in qa]}
    return '<script type="application/ld+json">' + json.dumps(data, ensure_ascii=False) + '</script>\n'

def bundle(page, body):
    return f'{FONTS}\n<style>{GHL_RESET}\n{css}</style>\n<div id="cbsite">\n{body}\n</div>\n'

out = ROOT / 'site/dist'; out.mkdir(parents=True, exist_ok=True)
for page in ['home', 'team', 'contact']:
    html = bundle(page, fill((SRC / f'{page}.html').read_text(), page))
    if page == 'home':
        html += faq_schema(html)
    (out / f'{page}.html').write_text(html)
    print(f'built site/dist/{page}.html  {len(html)//1024} KB')

# sign-up flow: header + flow + footer, served live from GitHub
start = fill(part('HEADER') + '\n' + (SRC / 'start.html').read_text() + '\n' + part('FOOTER'), 'start')
(ROOT / 'pages/start-here.html').write_text(bundle('start', start))
LOADER = (ROOT / 'build.py').read_text().split("LOADER = '''", 1)[1].split("'''", 1)[0]
loader = (LOADER
          .format(title='Start here (sign-up flow)', repo=REPO, slug='start-here')
          .replace('id="cbsl-mount"', 'id="cbsite-mount"').replace("getElementById('cbsl-mount')", "getElementById('cbsite-mount')"))
(ROOT / 'ghl-snippets/start-here.html').write_text(loader)
print('built pages/start-here.html and ghl-snippets/start-here.html')
