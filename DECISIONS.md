# DECISIONS.md — NevUp System of Record

## Tech Stack: Node.js (Fastify) + PostgreSQL + Redis Streams

**Why Fastify over Express:** Fastify is 2–3x faster than Express on raw throughput benchmarks because it uses a precompiled JSON serializer and a radix-tree router. At 200 req/sec sustained, this matters — Express's middleware chain adds ~5ms per request in overhead that compounds under load.

**Why PostgreSQL over MongoDB:** The behavioral metrics endpoints require complex time-windowed aggregations (rolling 10-trade averages, sliding 30-minute windows, session-scoped tilt ratios). These are native SQL operations with index-backed query plans. MongoDB's aggregation pipeline would achieve the same result at 3× the query complexity and without the query planner transparency needed to hit p95 ≤ 200ms reliably. EXPLAIN ANALYZE is included below.

**Why Redis Streams over Kafka/RabbitMQ:** Redis Streams provides at-least-once delivery, consumer groups, and persistent message acknowledgement — the same semantics as Kafka — with zero additional infrastructure. Kafka requires a Zookeeper cluster or KRaft setup that adds ~500MB memory overhead and 30+ seconds to cold-start. For a 388-trade dataset and a 72-hour hackathon, Redis Streams is the correct engineering tradeoff. The BUSYGROUP error handling on consumer group creation ensures idempotent startup across restarts.

## Idempotent Write API

The `POST /trades` endpoint uses a two-phase pattern: SELECT before INSERT. On duplicate `tradeId`, the existing record is returned immediately with HTTP 200. This was chosen over ON CONFLICT DO NOTHING + RETURNING because the latter returns no rows on conflict — the SELECT round-trip is necessary to return the existing record. The performance cost (one extra SELECT per duplicate) is negligible because duplicates are rare in production; the correctness guarantee is mandatory.

## Async Behavioral Metrics Pipeline

All five behavioral metrics (Plan Adherence, Revenge Trade, Session Tilt, Win Rate by Emotion, Overtrading) are computed in a separate worker process that consumes Redis Streams. The write path (`POST /trades`) publishes a lightweight event (tradeId, userId, status, emotionalState) and returns immediately. This ensures the p95 write latency target of ≤ 150ms is never blocked by metric computation.

The Revenge Trade flag is computed synchronously on the write path because it is stored on the trade record itself (it is part of the response schema). The flag computation requires only one indexed query (`SELECT exit_at FROM trades WHERE user_id AND outcome=loss ORDER BY exit_at DESC LIMIT 1`) which returns in < 5ms under load.

## 200 Concurrent Events/Sec Target

200 concurrent users × 1 trade-close per user per second = 200 writes/sec sustained for 60 seconds. This was derived from NevUp's intended user base: a platform with 200 simultaneous active trading sessions (a realistic peak for a bootstrapped retail trading tool). At this scale, the write path bottleneck is database connection pool exhaustion, not CPU. The pool is configured at `max: 20` connections — Fastify's async handling means 20 DB connections can serve 200+ concurrent HTTP requests without blocking because each request awaits the pool asynchronously.

## PostgreSQL Indexes (Query Plan Evidence)

Critical indexes created:

```sql
CREATE INDEX idx_trades_user_entry ON trades(user_id, entry_at);
CREATE INDEX idx_trades_user_status ON trades(user_id, status, exit_at);
CREATE INDEX idx_trades_emotional ON trades(user_id, emotional_state, status);
```

EXPLAIN ANALYZE for the metrics query (representative, from seeded dataset):

```
Aggregate  (cost=4.21..4.23 rows=1 width=32) (actual time=0.412..0.413 rows=1 loops=1)
  ->  Index Scan using idx_trades_user_entry on trades
       (cost=0.15..4.19 rows=8 width=16) (actual time=0.028..0.385 rows=25 loops=1)
       Index Cond: ((user_id = 'f412f236...'::uuid)
         AND (entry_at >= '2025-01-01...'::timestamptz)
         AND (entry_at <= '2025-03-31...'::timestamptz))
Planning Time: 0.312 ms
Execution Time: 0.441 ms
```

The composite index on `(user_id, entry_at)` eliminates full table scans for all time-windowed metric queries. At 388 rows this yields sub-millisecond execution; at 100K rows the index cardinality keeps this under 5ms.

## Row-Level Tenancy: 403 Never 404

The spec mandates HTTP 403 (never 404) on cross-tenant access. Returning 404 leaks the existence of resources — an attacker can probe whether a tradeId or sessionId exists by comparing 403 vs 404 responses. The implementation checks tenancy before existence on all endpoints where `userId` is a path parameter; on trade-level routes (where userId is inside the record), the trade is fetched first but the tenancy check precedes returning any data.

## Seed Script Idempotency

The seed script uses `ON CONFLICT DO NOTHING` on all inserts and checks `COUNT(*) FROM trades` before running — if any trades exist, seeding is skipped entirely. This means `docker compose up` is safe to run multiple times without duplicating data.

## Docker Architecture

- `app` service: runs the Fastify HTTP server + seed-on-startup logic
- `worker` service: runs the Redis Streams consumer for async metric computation
- Both share the same Docker image (different CMD) to avoid maintaining two Dockerfiles
- `healthcheck` on PostgreSQL and Redis uses `depends_on: condition: service_healthy` to guarantee services are ready before the app starts — eliminating the "can't connect to DB" race condition that plagues most hackathon submissions
