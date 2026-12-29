# Demo POS for store reviewers

App Store and Google Play reviewers cannot reach a POS on a restaurant's Wi-Fi.
This runs the real POS server with an invented restaurant, for them only.

- No cloud sync, no printer, no live keys: `start-demo.mjs` switches them all off itself.
- One login, "Demo Captain", a waiter. It cannot change prices, printers or settings.
- Data is wiped and seeded again at every start and daily at 10:00 UTC.

## Try it on this computer

    docker build -f apps/pos-local-server/demo/Dockerfile -t a9-demo-pos .
    docker run --rm -p 8090:8080 a9-demo-pos

In the app enter `<this computer's IP>:8090`, PIN `1234`.

## Put it online

Use a **new, separate** hosting project, never the production one, and do not copy
any production variables into it.

- Dockerfile path: `apps/pos-local-server/demo/Dockerfile`, build folder: repo root
- Variables: `DEMO_PIN` (optional, default `1234`). `PORT` is usually set by the host.
- Health check: `/health`. One instance only, no volume, no sleeping when idle.

## Text for the reviewer

> This app is for restaurant staff and normally connects to a point-of-sale server
> on the restaurant's own Wi-Fi. For review, please use our demo server:
> 1. On "Connect to POS" enter: https://YOUR-DEMO-ADDRESS (including https://)
> 2. Tap Connect, choose "Demo Captain" and enter PIN 1234.
> 3. Open a free table, add dishes, send them to the kitchen and take payment.
> All data is fictional, no real payment is taken, and it resets daily at 10:00 UTC.

Keep it running after approval: every app update is reviewed again.
