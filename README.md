# NevUp — System of Record (Track 1)

Trade journal engine with behavioral analytics, async metrics pipeline, and JWT multi-tenant auth.

## Quick Start

```bash
# 1. Copy seed data into the data/ directory
mkdir -p data
cp /path/to/nevup_seed_dataset.csv data/

# 2. Start everything
docker compose up

# API is live at http://localhost:4000
# Health check: http://localhost:4000/health
```

That's it. No manual steps. The app automatically:
- Runs DB migrations
- Seeds all 388 trades from the CSV
- Starts the Redis Streams metrics worker

## Generate a Test Token

```bash
node scripts/genToken.js f412f236-4edc-47a2-8f54-8763a6ed2ce8 "Alex Mercer"
# Copy the printed token
```

## API Examples

```bash
TOKEN="<paste token here>"
USER_ID="f412f236-4edc-47a2-8f54-8763a6ed2ce8"

# Health check (no auth required)
curl http://localhost:4000/health

# Get behavioral metrics
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:4000/users/$USER_ID/metrics?from=2025-01-01T00:00:00Z&to=2025-03-31T23:59:59Z&granularity=daily"

# Get behavioral profile
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:4000/users/$USER_ID/profile"

# Submit a trade (idempotent on tradeId)
curl -X POST http://localhost:4000/trades \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "tradeId": "550e8400-e29b-41d4-a716-446655440000",
    "userId": "'$USER_ID'",
    "sessionId": "b2c3d4e5-f6a7-8901-bcde-f12345678901",
    "asset": "AAPL",
    "assetClass": "equity",
    "direction": "long",
    "entryPrice": 178.45,
    "exitPrice": 182.30,
    "quantity": 10,
    "entryAt": "2025-01-06T09:35:00Z",
    "exitAt": "2025-01-06T11:20:00Z",
    "status": "closed",
    "planAdherence": 4,
    "emotionalState": "calm",
    "entryRationale": "Breakout above key resistance"
  }'

# Prove idempotency: same tradeId → 200 again
# (run same curl again — you get 200 with the same record)

# Cross-tenant 403 demo (use Alex's token for Jordan's data)
JORDAN_ID="fcd434aa-2201-4060-aeb2-f44c77aa0683"
curl -H "Authorization: Bearer $TOKEN" \
  "http://localhost:4000/users/$JORDAN_ID/metrics?from=2025-01-01T00:00:00Z&to=2025-03-31T23:59:59Z&granularity=daily"
# Returns: {"error":"FORBIDDEN","message":"Cross-tenant access denied.","traceId":"..."}
```

## Run Tests

```bash
# Start the stack first, then:
BASE_URL=http://localhost:4000 node --test tests/api.test.js
```

## Run Load Test

```bash
# Install k6: https://k6.io/docs/getting-started/installation/
# Generate a token first
TOKEN=$(node scripts/genToken.js f412f236-4edc-47a2-8f54-8763a6ed2ce8 | grep 'export AUTH_TOKEN' | cut -d'"' -f2)

k6 run k6/load_test.js \
  -e BASE_URL=http://localhost:4000 \
  -e AUTH_TOKEN=$TOKEN \
  --out json=k6/results.json
```

## Seed Trader Reference

| Trader | userId | Pathology |
|---|---|---|
| Alex Mercer | f412f236-4edc-47a2-8f54-8763a6ed2ce8 | revenge_trading |
| Jordan Lee | fcd434aa-2201-4060-aeb2-f44c77aa0683 | overtrading |
| Sam Rivera | 84a6a3dd-f2d0-4167-960b-7319a6033d49 | fomo_entries |
| Casey Kim | 4f2f0816-f350-4684-b6c3-29bbddbb1869 | plan_non_adherence |
| Morgan Bell | 75076413-e8e8-44ac-861f-c7acb3902d6d | premature_exit |
| Taylor Grant | 8effb0f2-f16b-4b5f-87ab-7ffca376f309 | loss_running |
| Riley Stone | 50dd1053-73b0-43c5-8d0f-d2af88c01451 | session_tilt |
| Drew Patel | af2cfc5e-c132-4989-9c12-2913f89271fb | time_of_day_bias |
| Quinn Torres | 9419073a-3d58-4ee6-a917-be2d40aecef2 | position_sizing_inconsistency |
| Avery Chen | e84ea28c-e5a7-49ef-ac26-a873e32667bd | control (no pathology) |

## Architecture

```
HTTP Request → Fastify App (port 4000)
                 ├── JWT Middleware (HS256 verify, tenancy check)
                 ├── POST /trades → PostgreSQL (idempotent upsert)
                 │                → Redis Streams (async event publish)
                 ├── GET  /users/:id/metrics → PostgreSQL (indexed queries)
                 ├── GET  /sessions/:id → PostgreSQL
                 └── GET  /health → PostgreSQL + Redis status

Redis Streams ← Trade Events
     ↓
Metrics Worker (separate process)
     ├── Plan Adherence Score (rolling 10-trade avg)
     ├── Session Tilt Index (loss-following ratio)
     ├── Win Rate by Emotion (running counts)
     └── Overtrading Detector (30-min sliding window)
```

