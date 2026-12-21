# Tomato Live architecture

## Day 1 request flow

```mermaid
flowchart LR
    Actors[Customer, restaurant, rider, admin] --> Auth[JWT and role checks]
    Auth --> Orders[Order API]
    Provider[Payment provider] --> Signature[Raw body HMAC verification]
    Signature --> Payments[Payment handler]
    Orders --> DB[(SQLite WAL)]
    Payments --> DB
    Eval[Optional test actor API] --> DB
```

## Data model

- Actors hold a role, initial coordinates and optional rider capacity. JWT subjects identify actors. Each protected request checks the stored role.
- Orders reference a customer, restaurant and optional rider. The unique customer and request key pair protects creation across retries. The order keeps the amount, destination, status and timestamps in Unix milliseconds.
- Payments reference one order each. The event ID is the primary key and the order ID is unique. Recording the event and marking the order paid share one transaction.

## Trade-offs

SQLite in WAL mode allows concurrent readers and a single writer. Each write transaction starts with `BEGIN IMMEDIATE` before reading mutable state. This prevents two writers from acting on the same old status. A failed check rolls back the transaction. Synchronous database work can block the Node event loop, so transactions contain only local operations. This design assumes one host with persistent disk. Throughput under the evaluator workload still needs measurement.

The mock checkout accepts a customer-supplied total and checks it against the signed amount. A production checkout would calculate prices from a merchant catalog.

## Planned dispatch boundary

The READY transition will insert a durable queue job in the same transaction. A separate worker will select nearby online riders. Offer acceptance must check the deadline, order ownership and remaining rider capacity together in a write transaction. The HTTP status handler will never search for riders.
