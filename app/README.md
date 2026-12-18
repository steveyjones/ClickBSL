# ClickBSL app (iPhone + Android)

One app, one login (email + 6-digit code). What each person sees depends on their role in Supabase:

| Role | Tabs |
|---|---|
| Client / booker | **Home** (Connect now: Call, Meet, Read/Write, Tech), **Book**, **Bookings**, Account |
| Interpreter | **Live** (go online, waiting queue, take calls), **My work** (offers, timesheets, schedule), Account |
| Staff (admin/ops/finance) | The client tabs, so the team can test the app. There is no staff view: the bookings team works from the web portals and the CRM. |

New people who sign in with an email we don't know get a client profile automatically.

**Stack:** Expo SDK 58 + Expo Router · Supabase (London) for login, data, realtime and edge functions · Daily for video (in-app web view) · Expo push for incoming-call alerts. Bookings made in the app sync to GHL through the existing `ghl-sync` trigger.

---

## 1. Turn on video (one-off, 5 minutes)

1. Create an account at **daily.co** and copy the **API key** (Developers → API keys).
2. In Supabase → **Edge Functions → Secrets**, add `DAILY_API_KEY` with that value.

Until the key is there, calls still connect, time and bill minutes, but show a "test mode" screen instead of video.

## 2. First build to TestFlight (one-off setup, then 2 commands)

You need Node 20+ on your Mac and your Apple Developer login.

```sh
git clone https://github.com/steveyjones/ClickBSL.git
cd ClickBSL/app
npm install
npx eas-cli@latest login          # Expo account (free) — create one at expo.dev if needed
npx eas-cli@latest init           # links the project and writes the projectId into app.json
npx eas-cli@latest build -p ios --profile production
npx eas-cli@latest submit -p ios --latest
```

`build` asks for your Apple ID once and creates the certificates and provisioning for you. `submit` uploads to App Store Connect; it then appears in **TestFlight** after Apple's processing (usually 10–30 minutes). Add testers in App Store Connect → TestFlight.

Android: `npx eas-cli@latest build -p android --profile preview` gives an installable APK link for testing.

### Push notifications
iOS push works automatically once built with EAS (it sets up the push key). Android push needs Firebase (FCM) credentials added with `npx eas-cli@latest credentials` — only needed before Android testing of call alerts.

## 3. Before replacing the live ClickBSL app

This build uses a **test bundle ID**: `uk.clickbsl.app.beta`. To ship as an update to the existing App Store/Play listing:
- change `ios.bundleIdentifier` and `android.package` in `app.json` to the current app's IDs,
- bump `version`,
- import existing users and their minute balances (each becomes a `people` row + a `funding_accounts` row with `services_allowed` including `on_demand`).

Also swap `assets/icon.png` and the Android icon files for the real ClickBSL app icon.

## Test accounts

- `trainingguyfx+12@gmail.com` — client **and** interpreter, with 300 test on-demand minutes. Sign in on two phones (or phone + second account) to test a full call: one taps **Call** on Home, the other goes **online** on Live and taps **Take this call**.
- `steve@clickmovements.com`, `george@positivesigns.uk` — staff (see the client tabs, for testing).

## Backend pieces (already deployed)

- **RPCs:** `request_call`, `accept_call`, `end_call` (bills minutes to the client's funding via the ledger), `set_online`, `create_booking`, `ensure_profile`.
- **Tables/views:** `calls` (queue + status), `push_tokens`, `live_board`.
- **Edge functions:** `video-room` (Daily room + token), `call-alert` (push to online interpreters). Source in `../supabase/functions/`.

## Developing

```sh
npm run typecheck
npx expo start          # needs a development build because of native modules:
npx eas-cli@latest build -p ios --profile development
```
