"""Builds the 4 website confirmation emails (same shell as the Transition templates T1-T6).
Run: python3 emails/confirmations.py  -> emails/confirm-*.html + emails/confirm-meta.json
CRM workflows send them when signup-intake tags a contact."""
import json, pathlib
ROOT = pathlib.Path(__file__).parent
F = "font-family:Montserrat, Arial, Helvetica, sans-serif;"
LOGO = "https://assets.cdn.filesafe.space/jWVYkhK8m7JctGKdVpG4/media/de763ecc-6098-461a-9899-d89da1ae49da.png"
PORTAL = "{{custom_values.clickbsl_portal_url}}"
BOOK = "{{custom_values.clickbsl_booking_url}}"
REPLY = "mailto:{{custom_values.clickbsl_reply_email}}"


def step(n, text):
    return (f'<tr><td valign="top" width="34" style="padding:0 0 14px 0;">'
            f'<div style="width:26px;height:26px;line-height:26px;border-radius:13px;background:#004899;color:#ffffff;{F}font-size:13px;font-weight:700;text-align:center;">{n}</div></td>'
            f'<td valign="top" style="padding:3px 0 14px 8px;{F}font-size:15px;line-height:22px;color:#1d2340;">{text}</td></tr>')


def chip(label, value):
    return (f'<tr><td class="pad" style="padding:4px 40px 0 40px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #d6e0f0;border-radius:10px;"><tr>'
            f'<td style="padding:10px 16px;{F}font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#4A5878;">{label}</td>'
            f'<td style="padding:10px 16px 10px 0;{F}font-size:15px;font-weight:700;color:#04193f;">{value}</td></tr></table></td></tr>')


def summary(rows):
    tr = "".join(f'<tr><td style="padding:9px 16px;{F}font-size:14px;color:#4A5878;border-top:{"0" if i == 0 else "1px solid #e3e9f4"};">{k}</td>'
                 f'<td align="right" style="padding:9px 16px;{F}font-size:15px;font-weight:700;color:#04193f;border-top:{"0" if i == 0 else "1px solid #e3e9f4"};">{v}</td></tr>' for i, (k, v) in enumerate(rows))
    return (f'<tr><td class="pad" style="padding:4px 40px 0 40px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
            f'style="border:1px solid #d6e0f0;border-radius:12px;">{tr}</table></td></tr>')


def build(e):
    paras = "".join(f'<p style="margin:0 0 14px 0;">{p}</p>' for p in e["intro"])
    steps = "".join(step(i + 1, t) for i, t in enumerate(e["steps"]))
    btn_text, btn_url = e["button"]
    return f'''<!DOCTYPE html>
<html lang="en-GB" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<title>{e["subject"]}</title>
<link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>
body{{margin:0;padding:0;background:#f2f5fa;}}
a{{color:#004899;}}
@media (max-width:620px){{ .wrap{{width:100%!important;}} .pad{{padding-left:22px!important;padding-right:22px!important;}} .h1{{font-size:24px!important;line-height:31px!important;}} .btn a{{display:block!important;}} }}
</style>
</head>
<body style="margin:0;padding:0;background:#f2f5fa;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">{e["preview"]}&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f2f5fa;">
<tr><td align="center" style="padding:28px 12px;">
<table role="presentation" class="wrap" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;">
<tr><td style="height:6px;line-height:6px;font-size:0;background:#E6007E;">&nbsp;</td></tr>
<tr><td class="pad" style="padding:26px 40px 8px 40px;">
<img src="{LOGO}" width="168" alt="ClickBSL" style="display:block;width:168px;max-width:168px;height:auto;border:0;"></td></tr>
<tr><td class="pad" style="padding:22px 40px 0 40px;">
<div style="{F}font-size:12px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#E6007E;">{e["eyebrow"]}</div>
<h1 class="h1" style="margin:8px 0 0 0;{F}font-size:28px;line-height:35px;font-weight:800;color:#04193f;">{e["h1"]}</h1></td></tr>
<tr><td class="pad" style="padding:18px 40px 0 40px;{F}font-size:16px;line-height:25px;color:#1d2340;">
<p style="margin:0 0 14px 0;">Hi {e.get("greet", '{{default contact.first_name "there"}}')},</p>
{paras}</td></tr>
{chip(*e["chip"]) if e.get("chip") else ""}{summary(e["summary"]) if e.get("summary") else ""}
<tr><td class="pad" style="padding:14px 40px 0 40px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef3fb;border-radius:12px;">
<tr><td style="padding:20px 20px 6px 20px;">
<div style="{F}font-size:13px;font-weight:700;color:#004899;margin:0 0 12px 0;">{e.get("steps_title", "What happens next")}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">{steps}</table>
</td></tr></table></td></tr>
<tr><td class="pad btn" align="left" style="padding:26px 40px 6px 40px;">
<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="{btn_url}" style="height:50px;v-text-anchor:middle;width:260px;" arcsize="50%" stroke="f" fillcolor="#E6007E"><center style="color:#ffffff;font-family:Arial,sans-serif;font-size:16px;font-weight:bold;">{btn_text}</center></v:roundrect><![endif]-->
<!--[if !mso]><!--><a href="{btn_url}" style="display:inline-block;background:#E6007E;color:#ffffff;{F}font-size:16px;font-weight:700;line-height:50px;padding:0 30px;border-radius:25px;text-decoration:none;text-align:center;">{btn_text} &rarr;</a><!--<![endif]-->
</td></tr>
<tr><td class="pad" style="padding:6px 40px 0 40px;{F}font-size:13px;line-height:20px;color:#53587a;">{e["small"]}</td></tr>
<tr><td class="pad" style="padding:24px 40px 30px 40px;{F}font-size:16px;line-height:25px;color:#1d2340;">
{e["signoff"]}<br><br>Best wishes,<br><strong style="color:#04193f;">The ClickBSL team</strong></td></tr>
<tr><td style="background:#04193f;padding:22px 40px;{F}font-size:12px;line-height:19px;color:#c9d3ea;" class="pad">
<strong style="color:#ffffff;">ClickBSL</strong> &middot; BSL interpreters on video and in person<br>
{e["footer"]}</td></tr>
</table>
</td></tr></table>
</body></html>'''


REPLY_NOTE = "Need to change something? Just reply to this email. It comes straight to our team."
EMAILS = {
    "web-booking": dict(
        name="ClickBSL Website – Booking request received",
        subject="We've got your booking request",
        preview="Thanks for booking with ClickBSL. Here's what happens next.",
        eyebrow="Booking request", h1="We've got your booking request",
        intro=["Thanks for booking with ClickBSL. Your request is with our bookings team now."],
        steps=["We match the right interpreter or CSW to your appointment.",
               "If you chose to pay yourself, we send you a price and a secure card payment link before we confirm.",
               "We email you to confirm. Your booking then shows in your client dashboard, with the joining link for online sessions."],
        button=("See my bookings", PORTAL), small=REPLY_NOTE,
        signoff="Thank you for choosing ClickBSL.",
        footer="You're getting this because you asked for a booking on clickbsl.com."),
    "web-signup": dict(
        name="ClickBSL Website – Sign-up received",
        subject="Thanks for signing up to ClickBSL",
        preview="We've got your details. Here's what happens next.",
        eyebrow="Thanks for signing up", h1="You're on your way",
        intro=["Thanks for choosing ClickBSL. We've got your details and our team is on it."],
        steps=["We check your details, and any Access to Work documents you sent.",
               "We get in touch to set you up: your Home device, the ClickBSL app or your Access to Work support.",
               "You're ready to connect with a BSL interpreter whenever you need one."],
        button=("Book an interpreter", BOOK), small=REPLY_NOTE,
        signoff="We're really glad to have you with us.",
        footer="You're getting this because you signed up on clickbsl.com."),
    "org-enquiry": dict(
        name="ClickBSL Website – Organisation enquiry received",
        subject="Thanks for your enquiry",
        preview="Thanks for getting in touch about ClickBSL for your organisation.",
        eyebrow="Organisations", h1="Thanks for getting in touch",
        intro=["Thanks for your interest in ClickBSL for your organisation. We've passed your enquiry to our team."],
        steps=["We look at what your organisation needs.",
               "We get in touch to talk it through, at a time that suits you.",
               "We set up your account, including invoicing and purchase orders, so your team can book straight away."],
        button=("Reply to us", REPLY), small="Anything to add? Just reply to this email. It comes straight to our team.",
        signoff="We look forward to working with you.",
        footer="You're getting this because you sent an enquiry on clickbsl.com."),
    "lsp-application-full": dict(
        name="ClickBSL Website – Interpreter / CSW application received",
        subject="Thanks for applying to work with ClickBSL",
        preview="We've got your application. Here's what happens next.",
        eyebrow="Application received", h1="Thanks for applying to work with ClickBSL",
        intro=["We've got your application and documents. Thank you for taking the time."],
        chip=("Reference", "{{contact.lsp_application_reference}}"),
        steps=["We check your registration, DBS and insurance.",
               "We contact your references (CSWs and notetakers) and let you know if anything is missing.",
               "We invite you to a short onboarding call and set up your interpreter dashboard."],
        button=("Reply to us", REPLY), small="Questions, or a document to add? Reply to this email and quote your reference.",
        signoff="We're looking forward to working with you.",
        footer="You're getting this because you applied to work with ClickBSL on clickbsl.com."),
    "signup-talk": dict(
        name="ClickBSL Website – Message received (talk to us)",
        subject="Thanks for getting in touch",
        preview="We've got your message. Here's what happens next.",
        eyebrow="Message received", h1="Thanks for getting in touch",
        intro=["Thanks for contacting ClickBSL. We've got your message and someone from our team will get back to you."],
        steps=["We read your message and pass it to the right person.",
               "We get in touch the way you asked us to: email, text or WhatsApp video.",
               "We talk through what you need and the best way to get you started."],
        button=("Book an interpreter", BOOK), small="Anything to add? Just reply to this email. It comes straight to our team.",
        signoff="Speak soon.",
        footer="You're getting this because you contacted ClickBSL on clickbsl.com."),
    "receipt": dict(
        name="ClickBSL – Payment receipt",
        subject="Your ClickBSL receipt {{receipt.number}}",
        preview="Thank you for your payment. Your receipt is attached.",
        greet='{{default receipt.customer.first_name "there"}}',
        eyebrow="Payment received", h1="Thank you for your payment",
        intro=["We've received your payment. Your receipt is attached to this email as a PDF, so you can keep it for your records."],
        summary=[("Receipt number", "{{receipt.number}}"), ("Date paid", "{{receipt.date_paid}}"), ("Amount paid", "{{receipt.currency_symbol}}{{receipt.total_amount}}")],
        steps_title="Your minutes",
        steps=["Minutes you've bought are added to your ClickBSL account straight away.",
               "Open the ClickBSL app or your client dashboard to see your balance.",
               "Tap Call, Meet, Read &amp; write or Tech whenever you need an interpreter."],
        button=("Open my dashboard", PORTAL), small="Questions about this payment? Just reply to this email. It comes straight to our team.",
        signoff="Thank you for choosing ClickBSL.",
        footer="You're getting this because you made a payment to ClickBSL."),
}

meta = {}
for tag, e in EMAILS.items():
    (ROOT / f"confirm-{tag}.html").write_text(build(e))
    meta[tag] = {k: e[k] for k in ("name", "subject", "preview")} | {"file": f"confirm-{tag}.html"}
(ROOT / "confirm-meta.json").write_text(json.dumps(meta, indent=1))
print("built", ", ".join(meta))
