# InstaGrab Unified Server

One single Express server designed to run **24/7 on 1 Render Free service** (~744 hrs/month < 750 hrs/month limit — never suspends for hours, ₹0, zero credit card).

## Routes
- `/` — Landing page, QR install card, Verify Key, Share button
- `/download` — Extension `instagrab-v1.3.0.zip`
- `/download/android` — Android `InstaGrab.apk` (`v1.3.0`)
- `/ext/config`, `/ext/social-proof`, `/licenses/check`
- `/mobile/app/config`
- `/admin/api/overview` (Bearer `ADMIN_API_KEY`)
- `/pay`, `/receipts`, `/rewards`, `/affiliate`
- `/health`

## Run & test
```powershell
npm.cmd install
npm.cmd test
npm.cmd start
```
