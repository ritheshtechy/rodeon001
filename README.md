# RodeOn

RodeOn is a motorcycle journey, fuel, payment, earnings and document ledger. It is an installable, offline-first web app (PWA), built from the RideLedger PRD v1.0.

## Run it locally
It is a static site with no build step. Serve the folder over http(s):

    npx serve .            # or: python3 -m http.server 8080

Then open http://localhost:8080. The camera, GPS, service worker and install features need **https** or **localhost**.

## Deploy on Vercel
Import the GitHub repo at vercel.com/new. Set Framework Preset to **Other**, leave the build command empty, and set the output directory to `.` (the repo root). `vercel.json` sets the caching and permission headers the service worker needs.

## Put it on your phone
Upload this folder to any static HTTPS host: Netlify Drop (drag the folder onto app.netlify.com/drop), Vercel, Cloudflare Pages or GitHub Pages. Open the URL in Chrome on Android and choose **Install app**. Long-press the icon to get the **Start / Stop ride**, **Scan fuel QR** and **Import payment screenshot** shortcuts. Once installed, RodeOn also shows up in Android's share sheet for screenshots.

## How the PRD maps to the web
| PRD (Android) | RodeOn web |
|---|---|
| Home-screen widget | PWA app shortcuts (`?action=toggle`) and a ride notification with a Stop action |
| Foreground GPS service | Geolocation `watchPosition` plus a screen wake lock. Each fix is saved to IndexedDB at once, so a ride survives a reload or crash. Browsers pause GPS while the screen is locked, so keep RodeOn open during rides. |
| ML Kit QR | `BarcodeDetector` where the browser has it, jsQR otherwise. Parses `upi://pay` and Bharat QR (EMVCo). |
| UPI intent | `upi://pay` link. Opens the UPI app on Android. |
| Share target | Web Share Target (installed PWA on Android) |
| ML Kit OCR | Tesseract.js, bundled in `vendor/` so it also works offline |
| SQLite and Supabase | IndexedDB on the device only. Use Profile → Export full backup to keep a copy. |
| Local notifications | Notifications appear when the app opens, and in the background through Periodic Background Sync (Chrome, installed app). There is also a calendar (.ics) export with alarms. |

## Files
`js/app.js` holds the screens and actions, `js/tracker.js` GPS tracking, `js/parse.js` the UPI QR and OCR parsers, `js/calc.js` the fuel, earnings and analytics maths, `js/db.js` storage, and `sw.js` offline support, share target and background reminders.

## Cloud login and sync (Supabase)
1. In Supabase → SQL Editor, run `supabase/schema.sql`. It creates the `records` table with row-level security, a private `rodeon-files` bucket and `delete_my_account()`.
2. Put your project URL and anon/publishable key in `js/config.js`, or enter them in the app under Profile and settings → Cloud sync.
3. In Supabase → Authentication → URL Configuration, set the Site URL to where RodeOn is hosted, so email confirmation and magic links come back to the app.

How sync works: IndexedDB stays the source of truth, so the app keeps working offline. Every change goes into an outbox and is pushed when the device is online. Changes from other devices are pulled by server timestamp. If two devices edit the same record, the newest edit wins. GPS routes travel inside each finished journey, and files go to `rodeon-files/<user id>/`.

## Not included yet
- Verified payments, because that needs an authorised bank or UPI source.
- DigiLocker or mParivahan verification.
- OCR on PDF documents. Images are read; PDFs are stored and their details entered by hand.
