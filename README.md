# Tomato Live

Backend for restaurant orders, rider dispatch and customer tracking. The API supports JWT roles, payments and the order lifecycle through delivery. It uses Node.js 24, Fastify and SQLite with R-tree support.

## Run locally

Use Node 24.13 or newer. From PowerShell, run

```powershell
npm.cmd ci
Copy-Item .env.example .env
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Put the generated value in `JWT_SECRET` in `.env`. Generate a second value for `WEBHOOK_SECRET`. On the evaluation deployment, use the signing secret supplied in the brief through the host's environment settings. Set `ENABLE_EVAL=true` for test logins. The default is off. The SQLite file at `DATABASE_PATH` needs persistent storage.

```powershell
npm.cmd test
npm.cmd start
```

Open [Swagger UI](http://localhost:3000/docs) or [OpenAPI JSON](http://localhost:3000/docs/json). Tests use isolated databases and temporary signing keys.

## Test logins and orders

1. Send the following JSON to `POST /api/eval/actors` with evaluation enabled.

   ```json
   {"riders":1,"restaurants":1,"customers":1,"near":{"lat":28.6,"lng":77.2},"rider_capacity":2}
   ```

2. Each actor has an ID and a 24-hour token. Riders also have a capacity. Use the customer's token in Swagger's Authorize dialog or send `Authorization: Bearer <token>`. An operator can run `npm run admin` locally against the same database to issue a one-hour admin token.
3. Send `POST /api/orders` with `Idempotency-Key: lunch-1` and the body below. Replace the placeholder with the restaurant's ID. Prices use positive integer minor units. Omitting the delivery point uses the customer's seed coordinates.

   ```json
   {"restaurant_id":"<restaurant UUID>","total":55000,"delivery_location":{"lat":28.61,"lng":77.21}}
   ```

4. A new order returns 201. A retry with the same customer, key and order details returns 200 with the current order. A changed request with that key returns 409. Read the order at `GET /api/orders/:id` as its customer, restaurant, assigned rider or an admin.
5. Send a signed `POST /api/payments/webhook` event with JSON `{"id":"evt-1","type":"payment.succeeded","data":{"order_id":"<order UUID>","amount":55000}}`. Set `X-Signature: t=<unix seconds>,v1=<hex digest>`. Compute HMAC-SHA256 using the webhook secret over the timestamp, a dot and the exact request bytes. See [the test helper](test/orders.test.js) for a working signer. The allowed clock difference is 300 seconds. A valid payment sets `paid` to true. Replays return 409 without changing the order.
6. Send `{"status":"ACCEPTED"}` to `POST /api/orders/:id/status` with the restaurant token. Use the same endpoint for later transitions.

| Current | Next | Who can act |
| --- | --- | --- |
| PLACED | ACCEPTED | Restaurant after payment |
| PLACED | CANCELLED | Customer or admin |
| ACCEPTED | CANCELLED | Restaurant or admin |
| ACCEPTED | READY | Restaurant |
| READY | PICKED_UP | Assigned rider |
| PICKED_UP | DELIVERED | Assigned rider |

Delivery and cancellation are terminal. Errors use `{"error":{"code":"...","message":"..."}}`. The mock payment flow records payment only. It does not issue refunds.

## Rider dispatch

Use the rider's token for these calls. The server starts the queue worker automatically.

1. Send `POST /api/riders/:id/location` with `{"lat":28.601,"lng":77.2}` every five seconds. Only a real ping makes a rider eligible. After 60 seconds of silence the rider goes offline.
2. Mark a paid, accepted order READY with the restaurant token. The worker searches within 5 km of the restaurant. If nobody is eligible it retries after a second.
3. Poll `GET /api/riders/:id/offers`. Each entry in `{"offers":[{"offer_id":"...","order_id":"..."}]}` reserves a slot for 30 seconds from issuance. An expired offer disappears and the worker tries the next eligible rider.
4. Send `POST /api/riders/:id/offers/:offerId/accept` with an empty body. Success returns `order_id` and `rider_id`. A stale or duplicate acceptance returns 409. Fetch the order to see its assigned rider. The rider can now mark it PICKED_UP and then DELIVERED.

## Project status

Local tests cover two dispatch workers sharing a database, parallel offers and accept requests, timeout rotation, and a simulated burst of 300 orders across 100 riders. The two-minute live workload, tracking, ETA, AI support, route batching, surge handling, rate limiting, moving-rider simulator, frontend and deployment are pending. See [architecture](ARCHITECTURE.md).

## AI usage log

Day 1 — Used OpenAI Codex for repository setup, API and database implementation, integration tests, dependency checks and documentation.

Day 2 — Used OpenAI Codex for spatial indexing, queued dispatch, offer acceptance, concurrency tests and documentation.
