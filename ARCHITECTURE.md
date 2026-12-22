# Tomato Live architecture

## Request flow

```mermaid
flowchart LR
    Actors[Customer, restaurant, rider, admin] --> Auth[JWT and role checks]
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
```

## Data model

- Actors hold a role, initial coordinates and optional rider capacity. JWT subjects identify actors. Each protected request checks the stored role.
- Orders reference a customer, restaurant and optional rider. The unique customer and request key pair protects creation across retries. The order keeps the amount, destination, status and timestamps in Unix milliseconds.
- Payments reference one order each. The event ID is the primary key and the order ID is unique. Recording the event and marking the order paid share one transaction.

## Trade-offs

SQLite in WAL mode allows concurrent readers and a single writer. Each write transaction starts with `BEGIN IMMEDIATE` before reading mutable state. This prevents two writers from acting on the same old status. A failed check rolls back the transaction. Synchronous database work can block the Node event loop, so transactions contain only local operations. This design assumes one host with persistent disk. Throughput under the evaluator workload still needs measurement.

The mock checkout accepts a customer-supplied total and checks it against the signed amount. A production checkout would calculate prices from a merchant catalog.

## Location writes and search

Each ping overwrites one position and one R-tree entry in the same transaction. The server timestamps receipt. At one ping per five seconds, 100 riders generate about 20 updates per second. Storage grows with rider count. The index stores points on a unit sphere. A bounding cube narrows the search, then exact chord distance filters the 5 km radius and ranks candidates. A ping at least 60 seconds old cannot qualify for dispatch or acceptance.

## Dispatch and concurrency

The READY transaction inserts one durable job keyed by order ID. On startup the database also queues unassigned READY orders from Day 1. A worker thread on a separate SQLite connection polls every 100 ms, processing up to 25 jobs per tick. In-memory tests use the same dispatcher on their private connection.

1. Each worker acquires the SQLite write lock and rechecks the earliest due job. The nearest eligible rider gets a unique offer. Active deliveries and unexpired reservations both count against capacity.
2. The job's due time becomes the 30-second deadline. A late request fails even if the worker has yet to rotate the offer. The worker prefers untried riders by distance, then the least recently offered rider. A retry generates a new offer ID. If nobody qualifies the job sleeps for one second.
3. Acceptance checks rider identity, offer ID and expiry under the write lock. The conditional order update requires READY, an empty rider field, a fresh ping and spare capacity. The same transaction deletes the job and its attempt history. A competing request sees the committed assignment or a missing offer.
4. READY and PICKED_UP orders with a rider count toward load. Delivery releases capacity automatically. A worker crash leaves committed jobs and deadlines available for restart.
