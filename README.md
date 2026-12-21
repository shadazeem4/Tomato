# Tomato Live

Backend for restaurant orders, rider dispatch and customer tracking. Day 1 covers JWT roles, order creation, payment verification and order transitions. The public repository uses Node.js 24, Fastify and SQLite.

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

Open [Swagger UI](http://localhost:3000/docs) or [OpenAPI JSON](http://localhost:3000/docs/json). Tests use isolated in-memory databases and temporary signing keys.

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

## Project status

Rider ingestion, queued dispatch, offers, tracking, ETA, AI support, batching, surge handling, rate limiting, the simulator, frontend and live deployment are pending. Today the API reaches READY. Tests seed an assignment to exercise pickup and delivery. See [architecture](ARCHITECTURE.md).

## AI usage log

Day 1 — Used OpenAI Codex for repository setup, API and database implementation, integration tests, dependency checks and documentation.
