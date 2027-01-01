"""Builds the internal staff guides (How it works pages).
Run: python3 src/guides/build_guides.py  ->  pages/guide-<key>.html + ghl-snippets/guide-<key>.html
Each CRM page holds the loader snippet, which fetches the latest page from GitHub."""
import json, pathlib, html, re
ROOT = pathlib.Path(__file__).resolve().parents[2]
CDN = 'https://cdn.jsdelivr.net/gh/steveyjones/ClickBSL@main/assets/brand'
URLS = json.loads((ROOT / 'src/guides/urls.json').read_text()) if (ROOT / 'src/guides/urls.json').exists() else {}


def guide_url(k):
    # a guide's own page; 'finance' alone is the Finance portal, so its guide is 'finance_guide'
    return URLS.get(f'{k}_guide') or URLS.get(k, '#')

ACTORS = {
    'client': ('Client', '#C2006A', '#FDEAF3'),
    'interp': ('Interpreter', '#004899', '#E6EEF8'),
    'team': ('Bookings team', '#0B6B5A', '#E3F4EF'),
    'system': ('Automatic', '#5A4BB5', '#EEEBFB'),
    'finance': ('Finance', '#9A5B00', '#FDF1DE'),
    'you': ('You', '#C2006A', '#FDEAF3'),
    'applicant': ('Applicant', '#C2006A', '#FDEAF3'),
}
I = {  # simple stroke icons
    'clock': '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    'send': '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>',
    'check': '<path d="M20 6 9 17l-5-5"/>',
    'search': '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
    'pound': '<path d="M17 19H7c2-2 2-5 1-8h7M6 11h8M16 6a4 4 0 0 0-7 2"/>',
    'form': '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/>',
    'users': '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/><circle cx="17" cy="9" r="2.5"/><path d="M17.5 14.5c2.2.3 3.6 2 4 4.5"/>',
    'bell': '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 20a2 2 0 0 0 4 0"/>',
    'cal': '<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/>',
    'shield': '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/>',
    'phone': '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M11 18h2"/>',
    'video': '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3"/>',
    'cloud': '<path d="M7 18a5 5 0 1 1 1-9.9A6 6 0 0 1 19.5 10 4 4 0 0 1 18 18z"/>',
    'key': '<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3"/>',
    'doc': '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>',
    'alert': '<path d="M12 3 2 21h20z"/><path d="M12 10v5M12 18h.01"/>',
    'undo': '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
}
svg = lambda k: f'<svg viewBox="0 0 24 24" aria-hidden="true">{I[k]}</svg>'

CSS = r'''
#cbg{color-scheme:light;position:fixed!important;inset:0!important;z-index:2147483000;overflow-y:auto;background:#F4F7FC;font:16px/1.55 Montserrat,system-ui,-apple-system,Segoe UI,sans-serif;color:#04193F;-webkit-font-smoothing:antialiased}
#cbg *{box-sizing:border-box}#cbg a{color:#004899}
#cbg .in{max-width:1180px;margin:0 auto;padding:0 28px}
#cbg .hero{background:radial-gradient(900px 420px at 88% -20%,rgba(230,0,126,.38),transparent 60%),linear-gradient(135deg,#04193F 0%,#004899 100%);color:#fff;padding:30px 0 92px}
#cbg .bar{display:flex;align-items:center;gap:16px;margin-bottom:46px;flex-wrap:wrap}
#cbg .bar img{height:30px}
#cbg .bar .lab{font-size:12px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;opacity:.75;border-left:1px solid rgba(255,255,255,.3);padding-left:16px}
#cbg .bar .sp{flex:1}
#cbg .bar a{color:#fff;opacity:.85;text-decoration:none;font-size:14px;font-weight:600;padding:7px 12px;border-radius:9px}
#cbg .bar a:hover,#cbg .bar a.on{opacity:1;background:rgba(255,255,255,.14)}
#cbg .eyebrow{display:inline-block;font-size:12.5px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#FF7CC4;margin-bottom:12px}
#cbg h1{font-size:clamp(32px,4.4vw,54px);line-height:1.06;font-weight:800;margin:0 0 16px;max-width:820px;letter-spacing:-.01em}
#cbg .lead{font-size:clamp(16px,1.6vw,19px);max-width:720px;opacity:.9;margin:0}
#cbg .chips{display:flex;flex-wrap:wrap;gap:10px;margin-top:26px}
#cbg .chip{display:inline-flex;align-items:center;gap:8px;background:rgba(255,255,255,.12);border:1px solid rgba(255,255,255,.22);border-radius:99px;padding:7px 14px;font-size:13.5px;font-weight:600}
#cbg .chip i{width:10px;height:10px;border-radius:50%;background:var(--bg);box-shadow:0 0 0 2px var(--c)}
#cbg .glance{display:grid;grid-template-columns:repeat(var(--n),minmax(0,1fr));gap:0;margin-top:-60px;background:#fff;border-radius:20px;box-shadow:0 24px 50px -28px rgba(4,25,63,.45);border:1px solid #E2E8F2;overflow:hidden}
#cbg .g{padding:22px 18px 20px;position:relative;border-right:1px solid #EDF1F7}
#cbg .g:last-child{border-right:0}
#cbg .g .n{width:30px;height:30px;border-radius:50%;background:var(--c);color:#fff;font-weight:800;font-size:14px;display:grid;place-items:center;margin-bottom:10px}
#cbg .g b{display:block;font-size:15px;line-height:1.3}
#cbg .g span{display:block;font-size:12px;font-weight:700;color:var(--c);margin-top:4px}
#cbg .g:not(:last-child)::after{content:"";position:absolute;right:-9px;top:34px;width:16px;height:16px;background:#fff;border-top:1px solid #E2E8F2;border-right:1px solid #E2E8F2;transform:rotate(45deg);z-index:1}
#cbg section{padding:56px 0 8px}
#cbg h2{font-size:clamp(24px,2.6vw,32px);font-weight:800;margin:0 0 6px;letter-spacing:-.01em}
#cbg .sub{color:#4A5878;margin:0 0 26px;max-width:760px}
#cbg .steps{position:relative;display:grid;gap:16px}
#cbg .steps::before{content:"";position:absolute;left:27px;top:20px;bottom:20px;width:3px;background:linear-gradient(#E6007E,#004899);border-radius:3px;opacity:.25}
#cbg .st{position:relative;display:grid;grid-template-columns:56px 1fr;gap:18px;align-items:start}
#cbg .st .dot{width:56px;height:56px;border-radius:16px;background:var(--bg);border:2px solid var(--c);display:grid;place-items:center;z-index:1;position:relative}
#cbg .st .dot svg{width:24px;height:24px;stroke:var(--c);fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
#cbg .st .dot em{position:absolute;top:-8px;right:-8px;width:22px;height:22px;border-radius:50%;background:var(--c);color:#fff;font-style:normal;font-size:11.5px;font-weight:800;display:grid;place-items:center;border:2px solid #F4F7FC}
#cbg .card{background:#fff;border:1px solid #E2E8F2;border-radius:16px;padding:18px 22px;box-shadow:0 10px 24px -22px rgba(4,25,63,.5)}
#cbg .st .card{border-left:5px solid var(--c)}
#cbg .who{display:inline-block;font-size:11.5px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:var(--c);background:var(--bg);border-radius:6px;padding:3px 8px;margin-bottom:8px}
#cbg h3{font-size:19px;margin:0 0 6px;font-weight:800}
#cbg .card p{margin:0 0 8px;color:#1D2B4A}
#cbg .card ul{margin:6px 0 4px;padding-left:20px}#cbg .card li{margin:3px 0}
#cbg .where{display:block;font-size:13px;color:#4A5878;margin-top:8px;padding-top:10px;border-top:1px dashed #E2E8F2}
#cbg .where b{color:#04193F}
#cbg .flow{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
#cbg .pill{display:inline-flex;align-items:center;gap:8px;background:#fff;border:1.5px solid var(--c);color:var(--c);border-radius:99px;padding:8px 14px;font-weight:700;font-size:14px}
#cbg .arr{color:#9AA7BF;font-weight:700}
#cbg .sts{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:12px;margin-top:18px}
#cbg .sts .card{padding:14px 16px}
#cbg .sts .pill{padding:4px 11px;font-size:12.5px;margin-bottom:6px}
#cbg .sts p{font-size:14px;margin:0}
#cbg .lanes{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}
#cbg .lane{border-top:5px solid var(--c)}
#cbg .lane h3{display:flex;align-items:center;gap:10px}
#cbg .lane h3 i{width:12px;height:12px;border-radius:50%;background:var(--c)}
#cbg .lane ul{padding-left:18px;margin:8px 0 0}#cbg .lane li{font-size:14.5px;margin:6px 0}
#cbg .rules{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px}
#cbg .rule .ic{width:40px;height:40px;border-radius:12px;background:#EEF3FB;display:grid;place-items:center;margin-bottom:10px}
#cbg .rule .ic svg{width:21px;height:21px;stroke:#004899;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
#cbg .rule h3{font-size:16px}#cbg .rule p{font-size:14.5px;margin:0}
#cbg .rule .big{font-size:26px;font-weight:800;color:#004899;line-height:1.1;margin-bottom:4px}
#cbg .ex{background:linear-gradient(135deg,#04193F,#0A2E66);color:#fff;border-radius:18px;padding:24px 26px;display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:16px}
#cbg .ex div{border-left:3px solid #FF4FB0;padding-left:14px}
#cbg .ex small{display:block;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;opacity:.7}
#cbg .ex strong{display:block;font-size:22px;font-weight:800;margin-top:2px}
#cbg .ex span{font-size:13px;opacity:.8}
#cbg details{background:#fff;border:1px solid #E2E8F2;border-radius:14px;margin:0 0 10px;padding:0 20px}
#cbg summary{cursor:pointer;list-style:none;font-weight:700;padding:16px 0;display:flex;justify-content:space-between;gap:16px}
#cbg summary::-webkit-details-marker{display:none}
#cbg summary::after{content:"+";font-size:22px;line-height:1;color:#E6007E;font-weight:600}
#cbg details[open] summary::after{content:"–"}
#cbg details p,#cbg details ul{margin:0 0 16px;color:#1D2B4A}
#cbg .links{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:12px}
#cbg .lk{display:flex;align-items:center;justify-content:space-between;gap:10px;background:#fff;border:1px solid #E2E8F2;border-radius:14px;padding:16px 18px;text-decoration:none;color:#04193F;font-weight:700}
#cbg .lk:hover{border-color:#004899;box-shadow:0 10px 24px -18px rgba(0,72,153,.6)}
#cbg .lk small{display:block;font-weight:500;color:#4A5878;font-size:13px}
#cbg .lk svg{width:18px;height:18px;stroke:#E6007E;fill:none;stroke-width:2.4;flex:none}
#cbg footer{margin-top:56px;background:#04193F;color:#C9D3EA;padding:28px 0;font-size:13px}
#cbg footer .in{display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center}
#cbg footer a{color:#fff;text-decoration:none;font-weight:600}
@media (max-width:860px){#cbg .glance{grid-template-columns:1fr 1fr}#cbg .g{border-bottom:1px solid #EDF1F7}#cbg .g::after{display:none}#cbg .bar .sp{display:none}}
@media (max-width:520px){#cbg .in{padding:0 18px}#cbg .glance{grid-template-columns:1fr}#cbg .st{grid-template-columns:44px 1fr;gap:12px}#cbg .st .dot{width:44px;height:44px;border-radius:13px}#cbg .steps::before{left:21px}}
@media print{#cbg{position:static!important;overflow:visible}#cbg .bar a{display:none}}
'''

DASHBOARD = 'https://pages.clickbsl.com/preview/Uc1D7coytoPoHMfVHOMF'
WORKER_GUIDES = {}  # guides for interpreters, CSWs and note-takers (worker_content.py): never put client charges or margin in these
GUIDES = {}  # key -> dict, filled below; order defines the nav
ARROW = '<svg viewBox="0 0 24 24"><path d="M7 17 17 7M8 7h9v9"/></svg>'


def actor(k):
    n, c, bg = ACTORS[k]
    return f'--c:{c};--bg:{bg}', n


def page(key, g, worker=False):
    # a guide only joins the menus once its CRM page exists (its URL is in urls.json)
    nav = ''.join(f'<a href="{html.escape(guide_url(k))}" class="{"on" if k == key else ""}">{G["short"]}</a>' for k, G in GUIDES.items() if guide_url(k) != '#' or k == key)
    if worker:  # interpreter guides only ever link to each other and the Interpreter dashboard
        nav = ''.join(f'<a href="?guide={k}" class="{"on" if k == key else ""}">{G["short"]}</a>' for k, G in WORKER_GUIDES.items()) + f'<a href="{DASHBOARD}">My dashboard</a>'
    chips = ''.join(f'<span class="chip" style="{actor(a)[0]}"><i></i>{actor(a)[1]}</span>' for a in g['actors'])
    glance = ''.join(f'<div class="g" style="{actor(s["who"])[0]}"><div class="n">{i + 1}</div><b>{s["short"]}</b><span>{actor(s["who"])[1]}</span></div>' for i, s in enumerate(g['steps']))
    steps = ''.join(
        f'<div class="st" style="{actor(s["who"])[0]}"><div class="dot">{svg(s["icon"])}<em>{i + 1}</em></div><div class="card">'
        f'<span class="who">{actor(s["who"])[1]}</span><h3>{s["title"]}</h3>{s["body"]}'
        + (f'<div class="where"><b>Where:</b> {s["where"]}</div>' if s.get('where') else '') + '</div></div>'
        for i, s in enumerate(g['steps']))
    out = [f'<!-- ClickBSL interpreter guide: {g["title"]}. Built by src/guides/build_guides.py; opened from the Interpreter dashboard with ?guide={key} -->' if worker else f'<!-- ClickBSL staff guide: {g["title"]}. Built by src/guides/build_guides.py; loaded live by ghl-snippets/guide-{key}.html -->',
           '<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;500;600;700;800&display=swap" rel="stylesheet">',
           f'<style>{CSS}</style>', '<div id="cbg">',
           f'<header class="hero"><div class="in"><div class="bar"><img src="{CDN}/clickbsl-logo-white-800.png" alt="ClickBSL"><span class="lab">{"Interpreter guides" if worker else "Staff guides"}</span><span class="sp"></span>{nav}</div>'
           f'<span class="eyebrow">{g["eyebrow"]}</span><h1>{g["title"]}</h1><p class="lead">{g["lead"]}</p><div class="chips">{chips}</div></div></header>',
           f'<div class="in"><div class="glance" style="--n:{len(g["steps"])}">{glance}</div></div>',
           f'<section><div class="in"><h2>Step by step</h2><p class="sub">{g["steps_sub"]}</p><div class="steps">{steps}</div></div></section>']
    for t2, sub2, st2 in ([g['steps2']] if g.get('steps2') else []) + g.get('steps_more', []):
        steps2 = ''.join(
            f'<div class="st" style="{actor(s["who"])[0]}"><div class="dot">{svg(s["icon"])}<em>{i + 1}</em></div><div class="card">'
            f'<span class="who">{actor(s["who"])[1]}</span><h3>{s["title"]}</h3>{s["body"]}'
            + (f'<div class="where"><b>Where:</b> {s["where"]}</div>' if s.get('where') else '') + '</div></div>'
            for i, s in enumerate(st2))
        out.append(f'<section><div class="in"><h2>{t2}</h2><p class="sub">{sub2}</p><div class="steps">{steps2}</div></div></section>')
    if g.get('example'):
        e = g['example']
        out.append(f'<section><div class="in"><h2>{e["title"]}</h2><p class="sub">{e["sub"]}</p><div class="ex">'
                   + ''.join(f'<div><small>{a}</small><strong>{b}</strong><span>{c}</span></div>' for a, b, c in e['cells']) + '</div></div></section>')
    if g.get('statuses'):
        flow = '<span class="arr">→</span>'.join(f'<span class="pill" style="--c:{c}">{n}</span>' for n, c, _ in g['statuses'] if not _.startswith('!'))
        cards = ''.join(f'<div class="card"><span class="pill" style="--c:{c}">{n}</span><p>{d.lstrip("!")}</p></div>' for n, c, d in g['statuses'])
        out.append(f'<section><div class="in"><h2>Statuses</h2><p class="sub">{g["status_sub"]}</p><div class="flow">{flow}</div><div class="sts">{cards}</div></div></section>')
    if g.get('lanes'):
        lanes = ''.join(f'<div class="card lane" style="{actor(a)[0]}"><h3><i></i>{actor(a)[1]}</h3><ul>{"".join(f"<li>{x}</li>" for x in items)}</ul></div>' for a, items in g['lanes'])
        out.append(f'<section><div class="in"><h2>Who does what</h2><p class="sub">Each person\'s part, in one place.</p><div class="lanes">{lanes}</div></div></section>')
    if g.get('rules'):
        rules = ''.join(f'<div class="card rule"><div class="ic">{svg(ic)}</div>' + (f'<div class="big">{big}</div>' if big else '') + f'<h3>{t}</h3><p>{d}</p></div>' for ic, big, t, d in g['rules'])
        out.append(f'<section><div class="in"><h2>{g.get("rules_title", "Rules and good to know")}</h2><p class="sub">{g["rules_sub"]}</p><div class="rules">{rules}</div></div></section>')
    if g.get('faq'):
        out.append('<section><div class="in">' + ('<h2>Common questions</h2><p class="sub">And what to do.</p>' if worker else '<h2>When things go wrong</h2><p class="sub">Common questions and what to do.</p>')
                   + ''.join(f'<details><summary>{q}</summary>{a}</details>' for q, a in g['faq']) + '</div></section>')
    if worker:
        out.append('<footer><div class="in"><b style="color:#fff">ClickBSL interpreter guides</b>'
                   + ''.join(f'<a href="?guide={k}">{G["short"]}</a>' for k, G in WORKER_GUIDES.items())
                   + f'<a href="{DASHBOARD}">My dashboard</a>'
                   + '<span style="margin-left:auto">Questions? Email <a href="mailto:team@clickbsl.co.uk">team@clickbsl.co.uk</a></span></div></footer></div>')
        return '\n'.join(out)
    links = ''.join(f'<a class="lk" href="{html.escape(URLS.get(u, "#"))}" target="_blank" rel="noopener"><span>{t}<small>{s}</small></span>{ARROW}</a>' for t, s, u in g['links'])
    out.append(f'<section><div class="in"><h2>Open the right page</h2><p class="sub">Where the work happens.</p><div class="links">{links}</div></div></section>')
    out.append('<footer><div class="in"><b style="color:#fff">ClickBSL staff guides</b>'
               + ''.join(f'<a href="{html.escape(guide_url(k))}">{G["short"]}</a>' for k, G in GUIDES.items() if guide_url(k) != '#')
               + '<span style="margin-left:auto">Questions about this guide? Ask Steve.</span></div></footer></div>')
    return '\n'.join(out)


LOADER = '''<!-- ClickBSL staff guide "{title}": paste once into a CRM Custom Code element. It always loads the latest version from GitHub. -->
<div id="cbsl-mount"><div style="font-family:Montserrat,system-ui,sans-serif;padding:40px;color:#04193f">Loading…</div></div>
<script>
(async function () {{
  var mount = document.getElementById('cbsl-mount');
  try {{
    var res = await fetch('https://raw.githubusercontent.com/steveyjones/ClickBSL/main/pages/guide-{key}.html?v=' + Date.now(), {{ cache: 'no-store' }});
    if (!res.ok) throw new Error('HTTP ' + res.status);
    var tpl = document.createElement('template'); tpl.innerHTML = await res.text();
    mount.innerHTML = ''; document.body.appendChild(mount); mount.appendChild(tpl.content);
  }} catch (e) {{
    mount.innerHTML = '<div style="font-family:system-ui;padding:40px;color:#9b1f1f">Sorry, this guide could not load. Please refresh. (' + e.message + ')</div>';
  }}
}})();
</script>
'''

exec((ROOT / 'src/guides/content.py').read_text())  # defines GUIDES content
exec((ROOT / 'src/guides/worker_content.py').read_text())  # defines WORKER_GUIDES content

for key, g in GUIDES.items():
    (ROOT / f'pages/guide-{key}.html').write_text(page(key, g))
    (ROOT / f'ghl-snippets/guide-{key}.html').write_text(LOADER.format(title=g['title'], key=key))
print('built', ', '.join(f'guide-{k}' for k in GUIDES))

BANNED = re.compile(r'margin|charge|ledger|owed to clickbsl|rate card|profit|client.s price|(?<!self-)billed', re.I)
for key, g in WORKER_GUIDES.items():
    out = page(key, g, worker=True)
    hit = BANNED.search(re.sub(r'<style>.*?</style>|<!--.*?-->|<[^>]+>', ' ', out, flags=re.S))
    if hit: raise SystemExit(f'interpreter guide {key} mentions "{hit.group()}": keep client charges and margin in the staff guides')
    (ROOT / f'pages/interpreter-guide-{key}.html').write_text(out)
print('built', ', '.join(f'interpreter-guide-{k}' for k in WORKER_GUIDES))
