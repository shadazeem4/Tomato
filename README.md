# Tomato Live

Backend for restaurant orders, rider dispatch and customer tracking. The API supports JWT roles, payments and the order lifecycle through delivery. It uses Java 17, Spring Boot, Spring JDBC and SQLite with R-tree support.

## Run locally

Install JDK 17 and set `JAVA_HOME` to its installation folder. The Maven wrapper downloads Maven on first use. For a fresh setup, run these commands in PowerShell.

```powershell
Copy-Item .env.example .env
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
[Convert]::ToBase64String($bytes)
```

Put the generated value in `JWT_SECRET` in `.env`. Generate a second value for `WEBHOOK_SECRET`. On the evaluation deployment, use the signing secret supplied in the brief through the host's environment settings. Set `ENABLE_EVAL=true` for test logins. The default is off. The SQLite file at `DATABASE_PATH` needs persistent storage.

```powershell
.\mvnw.cmd verify
& "$env:JAVA_HOME\bin\java.exe" -jar target/tomato-0.3.0.jar
```

Open the [customer tracker](http://localhost:3000/), [Swagger UI](http://localhost:3000/docs) or [OpenAPI JSON](http://localhost:3000/docs/json). Tests use isolated databases and temporary signing keys.

On Linux or macOS run `sh mvnw verify` and `java -jar target/tomato-0.3.0.jar`. When upgrading from the JavaScript version, stop the previous server and keep the existing `.env`, database path and signing keys. The Java application opens the same SQLite schema and accepts unexpired HS256 tokens.

## Test logins and orders

1. Send the following JSON to `POST /api/eval/actors` with evaluation enabled.

   ```json
   {"riders":1,"restaurants":1,"customers":1,"near":{"lat":28.6,"lng":77.2},"rider_capacity":2}
   ```

2. Each actor has an ID and a 24-hour token. Riders also have a capacity. Use the customer's token in Swagger's Authorize dialog or send `Authorization: Bearer <token>`. An operator can run `java -jar target/tomato-0.3.0.jar --admin` locally against the same database to issue a one-hour admin token.
3. Send `POST /api/orders` with `Idempotency-Key: lunch-1` and the body below. Replace the placeholder with the restaurant's ID. Prices use positive integer minor units. Omitting the delivery point uses the customer's seed coordinates.

   ```json
   {"restaurant_id":"<restaurant UUID>","total":55000,"delivery_location":{"lat":28.61,"lng":77.21}}
   ```

4. A new order returns 201. A retry with the same customer, key and order details returns 200 with the current order. A changed request with that key returns 409. Read the order at `GET /api/orders/:id` as its customer, restaurant, assigned rider or an admin.
5. Send a signed `POST /api/payments/webhook` event with JSON `{"id":"evt-1","type":"payment.succeeded","data":{"order_id":"<order UUID>","amount":55000}}`. Set `X-Signature: t=<unix seconds>,v1=<hex digest>`. Compute HMAC-SHA256 using the webhook secret over the timestamp, a dot and the exact request bytes. See [the payment test helper](src/test/java/live/tomato/TomatoTest.java) for a working signer. The allowed clock difference is 300 seconds. A valid payment sets `paid` to true. Replays return 409 without changing the order.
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
2. Mark a paid, accepted order READY with the restaurant token. The worker searches within 5 km of the restaurant. With three or more orders waiting for offers at one restaurant, or after a minute waiting, the radius expands to 8 km. If nobody is eligible it retries after a second.
3. Poll `GET /api/riders/:id/offers`. Each entry in `{"offers":[{"offer_id":"...","order_id":"..."}]}` reserves a slot for 30 seconds from issuance. An expired offer disappears and the worker tries the next eligible rider.
4. Send `POST /api/riders/:id/offers/:offerId/accept` with an empty body. Success returns `order_id` and `rider_id`. A stale or duplicate acceptance returns 409. Fetch the order to see its assigned rider. The rider can now mark it PICKED_UP and then DELIVERED.
5. Call `GET /api/riders/:id/route` with the same rider token. It returns `routes`, each with a `route_id`, pickup point and ordered `stops`. Two accepted READY orders from the same restaurant share one pickup when their destinations are within 1.5 km. Pick up both orders and deliver the stops in sequence. Each order still needs its own acceptance and status updates.

## Live tracking

The homepage starts on an illustrated demo route. Choose **Track an order**, enter the order UUID and paste the customer token. The browser opens the authenticated SSE stream and plots the pickup, rider and destination on a north-up coordinate diagram. The support buttons query the connected order. The token stays in memory for the session.

Use the customer's bearer token in a second terminal. Replace both placeholders in this PowerShell example.

```powershell
curl.exe -N -H "Authorization: Bearer <customer-token>" "http://localhost:3000/api/orders/<order-id>/track"
```

The SSE stream sends a JSON snapshot immediately, then changed snapshots and 15-second idle heartbeats. Each data frame includes `order_id`, `status`, `paid`, `updated_at`, `rider_id`, `location`, `pickup`, `delivery_location` and `eta_seconds`. Location includes `lat`, `lng` and `seen_at` in Unix milliseconds. Before assignment or after 60 seconds of silence, location and ETA are null. Delivery sets ETA to zero. Delivery and cancellation remove the location and close the stream. Reconnect with a valid bearer token to get current state.

## Order support

Send the following JSON to `POST /api/support/ask` with a customer or admin token. A customer may ask about their own orders.

```json
{"order_id":"<order UUID>","question":"Where is my order?"}
```

Try `Why is it late?` for a delay check. A local intent classifier selects the analysis. The response includes the answer, recorded status, ETA, delay category and the names of tools called. No external model key is required. Support covers these two intents. An admin can inspect the underlying timing and flag via `GET /api/admin/orders/:id/delay`.

## Rate limits

Token buckets start full and refill continuously. Support allows 20 requests per minute per actor. Other authenticated endpoints share 1,200 per minute per actor. The evaluation and payment endpoints have separate source-IP limits of 60 and 3,000 per minute. HTTP 429 includes a `Retry-After` header in seconds and a `RATE_LIMITED` error.

## Moving-rider simulator

Start a dedicated test instance with `ENABLE_EVAL=true`. From a second terminal in the project directory use the same webhook secret. Run one command per simulation. The first submits 200 orders in a burst. The second schedules 300 orders over 90 seconds, leaving about 30 seconds for the final deliveries. Omit `--paced` to submit all 300 as fast as the client pool permits.

```powershell
& "$env:JAVA_HOME\bin\java.exe" -jar target/tomato-0.3.0.jar --simulate
& "$env:JAVA_HOME\bin\java.exe" -jar target/tomato-0.3.0.jar --simulate --orders=300 --paced
```

The simulator targets the local server on `PORT` by default. Pass `--base-url=https://your-test-host` to select a test deployment. It creates 100 riders with two slots each, submits signed payments, polls offers, follows the shared routes and verifies each final assignment through HTTP. Movement advances in five-second ticks. The run fails on duplicate assignment, capacity overflow, incorrect ownership or a two-minute timeout. For repeat runs use a fresh database or let previous riders go offline for 60 seconds so they cannot receive new offers.

## Deployment

The [Dockerfile](Dockerfile) builds the same Java application with the Maven wrapper and runs it as a non-root user. Run tests before building the image. Supply secrets at runtime and mount a writable volume at `/data` for UID 10001. Use the settings below for either Docker or a direct JAR deployment.

```sh
sh mvnw -B verify
docker build -t tomato-live .
docker run --rm -p 127.0.0.1:3000:3000 --env-file .env -e SERVER_ADDRESS=0.0.0.0 -e PORT=3000 -e DATABASE_PATH=/data/tomato.sqlite -v tomato-data:/data tomato-live
```

For Render, select the Docker runtime, branch `main` and one instance. Set `SERVER_FORWARD_HEADERS_STRATEGY=native` behind the platform proxy. The [free tier](https://render.com/docs/free) can cold-start after idle periods and clears local files on restart or spin-down. Use an always-on service with persistent storage for uninterrupted availability and durable orders.

1. On a JDK 17 build host, run `sh mvnw -B verify`. Deploy the resulting `target/tomato-0.3.0.jar` with Java 17. The start command is `java -jar target/tomato-0.3.0.jar`.
2. Use one always-on instance with a persistent local disk. Set `DATABASE_PATH` to a file such as `/data/tomato.sqlite`. Mount the directory and grant the service write access for SQLite's WAL and shared-memory files. Keep the host's `PORT` setting.
3. Supply a stable random `JWT_SECRET` and the evaluation `WEBHOOK_SECRET` from the brief through the host's secret settings. Set `ENABLE_EVAL=true` for the evaluation period. The actor endpoint creates test identities without a login, so keep this environment isolated from real customer data.
4. Forward the Authorization header over HTTPS. Disable response buffering on the tracking route and allow idle periods longer than the 15-second heartbeat. Use `GET /docs/json` as an HTTP startup check.
5. In a private browser session, open the tracker and Swagger UI. Create actors and a paid order, confirm movement arrives over SSE and check a late acceptance returns 409. Run the paced simulator on an isolated instance with the same settings. Keep the submission service running through January 31.

## Project status

The build includes the mandatory API, tracking page, shared routes, surge-aware search, rate limits and simulator. The 14 integration tests check order and payment rules, concurrent acceptance, capacity, deadline rotation, queue recovery, stale locations, tracking, support and the three bonuses. See [architecture](ARCHITECTURE.md).

### Local verification

These are individual runs of the packaged JAR on localhost with separate SQLite files. The simulator checked the final rider and delivery status for every order. Both runs completed without a detected duplicate assignment or capacity violation.

| Workload | Riders | Delivered | Shared routes | Elapsed |
| --- | ---: | ---: | ---: | ---: |
| Default burst | 100 | 200 / 200 | 100 | 16.79 s |
| Paced over 90 seconds | 100 | 300 / 300 | 143 | 102.17 s |

In a separate restart check, the server stopped with an open offer and restarted on the same database and keys. The pending offer ID survived. Retrying order creation returned the original order, and replaying the payment returned 409. Polling observed the replacement offer after about 30.55 seconds. The first rider received 409 and the second completed delivery. The integration tests also check the exact deadline with a controlled clock.

## AI usage log

Day 1 — Used OpenAI Codex for repository setup, API and database implementation, integration tests, dependency checks and documentation.

Day 2 — Used OpenAI Codex for spatial indexing, queued dispatch, offer acceptance, concurrency tests and documentation.

Day 3 — Used OpenAI Codex for SSE tracking, ETA calculation, local intent classification, support tools, delay flags, tests and documentation.

Java migration — Used OpenAI Codex to port the backend to Spring Boot, translate tests to JUnit and check compatibility with the original tokens, orders and queue.

Day 4 — Used OpenAI Codex to add the rider route API, surge handling, rate limits, simulator, browser tracker and tests, then investigate SQLite contention under load.

Release preparation — Used OpenAI Codex to add paced simulation and recovery tests, run local checks and prepare deployment instructions and walkthrough notes.

Day 5 — Used OpenAI Codex to prepare the Docker deployment, rerun the build and check the release configuration.
