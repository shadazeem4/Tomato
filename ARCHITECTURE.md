# Tomato Live architecture

## Request flow

```mermaid
flowchart LR
    Actors[Customer, restaurant, rider, admin] --> Auth[JWT, roles and rate limits]
    Browser[Customer tracker] --> Auth
    Auth --> Orders[Order API]
    Provider[Payment provider] --> Signature[Raw body HMAC verification]
    Signature --> Payments[Payment handler]
    Orders --> DB[(SQLite WAL)]
    Payments --> DB
    Eval[Optional test actor API] --> DB
    Auth --> Riders[Rider locations and offers]
    Riders --> DB
    DB -->|Due jobs| Worker[Dispatch worker thread]
    Worker -->|Reserve slot and issue offer| DB
    Auth --> Tracking[SSE gateway]
    Auth --> Support[Support and ops]
    Tracking --> Tools[Order snapshot and ETA]
    Support --> Tools
    Tools --> DB
```

## Data model

- Actors hold a role, initial coordinates and optional rider capacity. JWT subjects identify actors. Each protected request checks the stored role.
- Orders reference a customer, restaurant and optional rider. The unique customer and request key pair protects creation across retries. The order keeps the amount, destination, status and timestamps in Unix milliseconds.
- Payments reference one order each. The event ID is the primary key and the order ID is unique. Recording the event and marking the order paid share one transaction.
- Each shared route has two rows in `route_stops`. Its order ID primary key prevents an order joining multiple routes. A unique route and sequence pair prevents two orders taking the same position.

## Trade-offs

SQLite in WAL mode allows concurrent readers and a single writer. Spring JDBC uses the SQLite driver's `IMMEDIATE` transaction mode to acquire the write lock before reading mutable state. This prevents two writers from acting on the same old status. A failed check rolls back the transaction. Under a local write burst, concurrent connections hit SQLite lock timeouts. The application now queues database access through one Hikari connection per process. Reads also wait behind writes. This design assumes one host with persistent disk.

Rate limits use in-memory token buckets with atomic updates per actor or IP. Idle buckets expire after one minute. Each process has its own limits, and restarting resets them.

The mock checkout accepts a customer-supplied total and checks it against the signed amount. A production checkout would calculate prices from a merchant catalog.

## Location writes and search

Each ping overwrites one position and one R-tree entry in the same transaction. The server timestamps receipt. At one ping per five seconds, 100 riders generate about 20 updates per second. Storage grows with rider count. The index stores points on a unit sphere. A bounding cube narrows the search, then exact chord distance filters the 5 km radius and ranks candidates. A ping at least 60 seconds old cannot qualify for dispatch or acceptance.

## Dispatch and concurrency

The READY transaction inserts one durable job keyed by order ID. On startup the database also queues unassigned READY orders from Day 1. A Spring scheduled worker polls every 100 ms, processing up to 25 jobs per tick. Each job runs in its own transaction. Tests drive the same worker explicitly against a temporary SQLite file.

1. Each worker acquires the SQLite write lock and rechecks the earliest due job. The nearest eligible rider gets a unique offer. Active deliveries and unexpired reservations both count against capacity.
2. The job's due time becomes the 30-second deadline. A late request fails even if the worker has yet to rotate the offer. The worker prefers untried riders by distance, then the least recently offered rider. A retry generates a new offer ID. If nobody qualifies the job sleeps for one second.
3. Acceptance checks rider identity, offer ID and expiry under the write lock. The conditional order update requires READY, an empty rider field, a fresh ping and spare capacity. The same transaction deletes the job and its attempt history. A competing request sees the committed assignment or a missing offer.
4. READY and PICKED_UP orders with a rider count toward load. Delivery releases capacity automatically. A worker crash leaves committed jobs and deadlines available for restart.

The worker expands the 5 km radius to 8 km when a kitchen has at least three READY orders without live offers, or an order has waited 60 seconds. It still sorts candidates by attempt history and distance. Each job recalculates demand, so the search shrinks as the backlog clears.

Acceptance also checks for an unpaired READY order with the same rider and kitchen. If their drops are within 1.5 km, both orders share a route. Visiting the closer drop first minimizes the two-stop distance from a common origin. Route order guides the rider. Delivery still uses each order's state machine.

## Tracking and ETA

The gateway checks the JWT and order owner before opening a stream. Local writes trigger updates after commit. A one-second reconciliation pass reads each watched order once to detect stale pings and changes committed by other processes. Connections for the same order share that read. Slow clients can reconnect for the latest snapshot. The gateway keeps no event history.

Before pickup the estimate covers rider to restaurant, two minutes for handoff, then restaurant to destination. After pickup only the destination leg remains. For the second customer the estimate includes the outstanding first stop and one minute for handoff. The stream exposes only the subscribing customer's destination. The estimate multiplies great-circle distance by 1.25 for indirect roads and assumes 20 km/h, with a one-minute minimum while active. These are approximations without live traffic or road routing.

## Support and operations

A local multinomial Naive Bayes model learns word counts from labeled example questions in [Support.java](src/main/java/live/tomato/Support.java). It chooses between location and delay analysis. Every answer calls `get_order` using the authenticated actor and supplied order ID. Delay questions also call `classify_delay`. Templates draw all order facts from the tools. Unsupported phrasing may select the closest known intent.

The operations endpoint measures time since the last order update. Payment confirmation, rider assignment and status transitions reset this clock. The following review thresholds are project defaults. A flag identifies where to investigate. External causes such as traffic require separate evidence.

| Stage | Flag after |
| --- | --- |
| Payment or restaurant acceptance pending | 5 min |
| Restaurant preparation | 20 min |
| Waiting for rider assignment | 30 sec |
| Assigned, awaiting pickup | 10 min |
| In transit | 30 min |
| Assigned rider without a fresh ping | As soon as the location goes stale |
