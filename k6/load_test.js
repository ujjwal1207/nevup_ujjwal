/**
 * k6 Load Test — NevUp Trade Journal Engine
 * Target: 200 concurrent trade-close events/sec for 60 seconds
 * p95 write latency <= 150ms
 *
 * Run: k6 run k6/load_test.js --out json=k6/results.json
 * HTML report: k6 run k6/load_test.js --out html=k6/report.html
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';
import { uuidv4 } from 'https://jslib.k6.io/k6-utils/1.4.0/index.js';

// Custom metrics
const errorRate = new Rate('errors');
const writeLatency = new Trend('write_latency_ms', true);

export const options = {
  scenarios: {
    trade_close_load: {
      executor: 'constant-vus',
      vus: 200,
      duration: '60s',
    },
  },
  thresholds: {
    // p95 write latency must be <= 150ms
    'write_latency_ms': ['p(95)<150'],
    // Error rate must be < 1%
    'errors': ['rate<0.01'],
    // HTTP failures < 1%
    'http_req_failed': ['rate<0.01'],
  },
};

// Test tokens for the 10 seed traders (pre-generated for the hackathon secret)
// In practice, generate fresh tokens using the signJWT helper
const TEST_USERS = [
  { userId: 'f412f236-4edc-47a2-8f54-8763a6ed2ce8', name: 'Alex Mercer' },
  { userId: 'fcd434aa-2201-4060-aeb2-f44c77aa0683', name: 'Jordan Lee' },
  { userId: '84a6a3dd-f2d0-4167-960b-7319a6033d49', name: 'Sam Rivera' },
  { userId: '4f2f0816-f350-4684-b6c3-29bbddbb1869', name: 'Casey Kim' },
  { userId: '75076413-e8e8-44ac-861f-c7acb3902d6d', name: 'Morgan Bell' },
];

// Simple HS256 JWT signer in pure k6 (no Node.js crypto)
// For load testing, we use pre-signed tokens via __ENV
const BASE_URL = __ENV.BASE_URL || 'http://localhost:4000';
const AUTH_TOKEN = __ENV.AUTH_TOKEN || ''; // Set via k6 env var

function getHeaders(token) {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  };
}

const ASSET_CLASSES = ['equity', 'crypto', 'forex'];
const DIRECTIONS = ['long', 'short'];
const EMOTIONAL_STATES = ['calm', 'anxious', 'greedy', 'fearful', 'neutral'];
const ASSETS = ['AAPL', 'TSLA', 'BTC/USD', 'ETH/USD', 'EUR/USD', 'NVDA', 'SOL/USD'];

function randomEntry(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

export default function () {
  if (!AUTH_TOKEN) {
    console.error('AUTH_TOKEN env var required. Generate via: node scripts/genToken.js <userId>');
    return;
  }

  const user = TEST_USERS[Math.floor(Math.random() * TEST_USERS.length)];
  const sessionId = uuidv4();
  const tradeId = uuidv4();
  const entryPrice = parseFloat((100 + Math.random() * 500).toFixed(2));
  const exitPrice = parseFloat((entryPrice * (0.95 + Math.random() * 0.1)).toFixed(2));
  const direction = randomEntry(DIRECTIONS);

  const payload = JSON.stringify({
    tradeId,
    userId: user.userId,
    sessionId,
    asset: randomEntry(ASSETS),
    assetClass: randomEntry(ASSET_CLASSES),
    direction,
    entryPrice,
    exitPrice,
    quantity: parseFloat((1 + Math.random() * 10).toFixed(4)),
    entryAt: new Date(Date.now() - 3600000).toISOString(),
    exitAt: new Date().toISOString(),
    status: 'closed',
    planAdherence: Math.ceil(Math.random() * 5),
    emotionalState: randomEntry(EMOTIONAL_STATES),
    entryRationale: 'Load test entry',
  });

  const start = Date.now();
  const res = http.post(`${BASE_URL}/trades`, payload, {
    headers: getHeaders(AUTH_TOKEN),
    timeout: '5s',
  });
  const latency = Date.now() - start;

  writeLatency.add(latency);

  const success = check(res, {
    'status is 200': (r) => r.status === 200,
    'has tradeId': (r) => {
      try {
        return JSON.parse(r.body).tradeId !== undefined;
      } catch {
        return false;
      }
    },
    'latency < 150ms': () => latency < 150,
  });

  errorRate.add(!success);

  // Idempotency test: re-submit same tradeId, must still return 200
  if (Math.random() < 0.1) {
    const idempotentRes = http.post(`${BASE_URL}/trades`, payload, {
      headers: getHeaders(AUTH_TOKEN),
      timeout: '5s',
    });
    check(idempotentRes, {
      'idempotent duplicate returns 200': (r) => r.status === 200,
    });
  }

  sleep(0); // no sleep - maximum throughput test
}

export function handleSummary(data) {
  return {
    'k6/summary.json': JSON.stringify(data, null, 2),
    stdout: textSummary(data, { indent: '  ', enableColors: true }),
  };
}

// k6 built-in text summary
function textSummary(data, opts = {}) {
  const indent = opts.indent || '';
  const lines = [`\n${indent}=== NevUp Load Test Summary ===`];
  const metrics = data.metrics;

  if (metrics.write_latency_ms) {
    const m = metrics.write_latency_ms.values;
    lines.push(`${indent}Write Latency p50: ${m['p(50)']?.toFixed(1)}ms`);
    lines.push(`${indent}Write Latency p95: ${m['p(95)']?.toFixed(1)}ms  (target: <150ms)`);
    lines.push(`${indent}Write Latency p99: ${m['p(99)']?.toFixed(1)}ms`);
  }
  if (metrics.errors) {
    lines.push(`${indent}Error rate: ${(metrics.errors.values.rate * 100).toFixed(2)}%`);
  }
  if (metrics.http_reqs) {
    lines.push(`${indent}Total requests: ${metrics.http_reqs.values.count}`);
    lines.push(`${indent}RPS: ${metrics.http_reqs.values.rate?.toFixed(1)}`);
  }
  lines.push(`${indent}================================\n`);
  return lines.join('\n');
}
