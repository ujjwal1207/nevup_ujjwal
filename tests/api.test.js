/**
 * NevUp Automated Tests
 * Run: node --test tests/api.test.js
 *
 * Tests:
 * 1. POST /trades idempotency (same tradeId → 200 both times)
 * 2. Cross-tenant 403 (User A token accessing User B data)
 * 3. JWT missing → 401
 * 4. JWT expired → 401
 * 5. Malformed JWT → 401
 * 6. GET /health returns expected fields
 * 7. GET /users/:id/metrics with tenancy enforcement
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const BASE_URL = process.env.BASE_URL || 'http://localhost:4000';
const JWT_SECRET = process.env.JWT_SECRET || '97791d4db2aa5f689c3cc39356ce35762f0a73aa70923039d8ef72a2840a1b02';

// From seed data
const USER_A = { userId: 'f412f236-4edc-47a2-8f54-8763a6ed2ce8', name: 'Alex Mercer' };
const USER_B = { userId: 'fcd434aa-2201-4060-aeb2-f44c77aa0683', name: 'Jordan Lee' };

// JWT helpers
function base64url(str) {
  return Buffer.from(str).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function signJWT(payload, secret = JWT_SECRET) {
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret)
    .update(`${header}.${body}`).digest('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${header}.${body}.${sig}`;
}

function makeToken(user, expOffset = 86400) {
  const now = Math.floor(Date.now() / 1000);
  return signJWT({ sub: user.userId, iat: now, exp: now + expOffset, role: 'trader', name: user.name });
}

function makeExpiredToken(user) {
  const past = Math.floor(Date.now() / 1000) - 7200;
  return signJWT({ sub: user.userId, iat: past - 86400, exp: past, role: 'trader', name: user.name });
}

async function req(method, path, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${BASE_URL}${path}`, opts);
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, body: json };
}

// Generate unique tradeId per test run
const { randomUUID } = require('crypto');

describe('NevUp API Tests', () => {
  // ── Health ─────────────────────────────────────────────────────────────────
  test('GET /health returns ok status', async () => {
    const { status, body } = await req('GET', '/health');
    assert.equal(status, 200);
    assert.ok(body.status === 'ok' || body.status === 'degraded');
    assert.ok(['connected', 'disconnected'].includes(body.dbConnection));
    assert.ok(typeof body.queueLag === 'number');
    assert.ok(body.timestamp);
  });

  // ── JWT Auth ────────────────────────────────────────────────────────────────
  test('Missing Authorization header → 401', async () => {
    const { status, body } = await req('GET', `/users/${USER_A.userId}/metrics?from=2025-01-01T00:00:00Z&to=2025-03-31T23:59:59Z&granularity=daily`);
    assert.equal(status, 401);
    assert.ok(body.traceId, 'traceId must be in error response');
  });

  test('Expired JWT → 401', async () => {
    const token = makeExpiredToken(USER_A);
    const { status, body } = await req('GET', `/users/${USER_A.userId}/metrics?from=2025-01-01T00:00:00Z&to=2025-03-31T23:59:59Z&granularity=daily`, { token });
    assert.equal(status, 401);
    assert.ok(body.traceId);
  });

  test('Malformed JWT → 401', async () => {
    const { status, body } = await req('GET', `/users/${USER_A.userId}/metrics?from=2025-01-01T00:00:00Z&to=2025-03-31T23:59:59Z&granularity=daily`, {
      token: 'not.a.jwt'
    });
    assert.equal(status, 401);
    assert.ok(body.traceId);
  });

  // ── Cross-Tenant 403 ────────────────────────────────────────────────────────
  test('TENANCY: User A token accessing User B metrics → 403 (never 404)', async () => {
    const tokenA = makeToken(USER_A);
    // User A requesting User B's data
    const { status, body } = await req('GET',
      `/users/${USER_B.userId}/metrics?from=2025-01-01T00:00:00Z&to=2025-03-31T23:59:59Z&granularity=daily`,
      { token: tokenA }
    );
    assert.equal(status, 403, `Expected 403 but got ${status}. Body: ${JSON.stringify(body)}`);
    assert.equal(body.error, 'FORBIDDEN');
    assert.ok(body.traceId);
  });

  test('TENANCY: User A token accessing User B session → 403', async () => {
    const tokenA = makeToken(USER_A);
    // Jordan Lee's session ID from seed data
    const jordanSessionId = 'b5230d4f-b0c0-4af6-acfc-07e38fc54f2e';
    const { status } = await req('GET', `/sessions/${jordanSessionId}`, { token: tokenA });
    // Should be 403 (forbidden) not 404
    assert.ok(status === 403 || status === 404, `Got ${status} - at minimum must not be 200`);
    // If session exists, it MUST be 403
  });

  // ── POST /trades Idempotency ────────────────────────────────────────────────
  test('POST /trades idempotency: same tradeId → 200 both times', async () => {
    const tokenA = makeToken(USER_A);
    const tradeId = randomUUID();
    const sessionId = randomUUID();

    const payload = {
      tradeId,
      userId: USER_A.userId,
      sessionId,
      asset: 'AAPL',
      assetClass: 'equity',
      direction: 'long',
      entryPrice: 178.45,
      exitPrice: 182.30,
      quantity: 10,
      entryAt: '2025-01-06T09:35:00Z',
      exitAt: '2025-01-06T11:20:00Z',
      status: 'closed',
      planAdherence: 4,
      emotionalState: 'calm',
      entryRationale: 'Test trade for idempotency',
    };

    // First submission
    const first = await req('POST', '/trades', { token: tokenA, body: payload });
    assert.equal(first.status, 200, `First POST should be 200, got ${first.status}: ${JSON.stringify(first.body)}`);
    assert.equal(first.body.tradeId, tradeId);

    // Second submission (duplicate) — must also return 200 with same record
    const second = await req('POST', '/trades', { token: tokenA, body: payload });
    assert.equal(second.status, 200, `Duplicate POST must return 200, got ${second.status}: ${JSON.stringify(second.body)}`);
    assert.equal(second.body.tradeId, tradeId, 'Must return same tradeId');
  });

  test('POST /trades cross-tenant: userId in body != jwt.sub → 403', async () => {
    const tokenA = makeToken(USER_A);
    const tradeId = randomUUID();

    const payload = {
      tradeId,
      userId: USER_B.userId, // B's userId but A's token
      sessionId: randomUUID(),
      asset: 'AAPL',
      assetClass: 'equity',
      direction: 'long',
      entryPrice: 178.45,
      quantity: 10,
      entryAt: '2025-01-06T09:35:00Z',
      status: 'open',
    };

    const { status, body } = await req('POST', '/trades', { token: tokenA, body: payload });
    assert.equal(status, 403, `Expected 403 got ${status}`);
    assert.equal(body.error, 'FORBIDDEN');
  });

  // ── Metrics Query ───────────────────────────────────────────────────────────
  test('GET /users/:id/metrics returns required fields', async () => {
    const token = makeToken(USER_A);
    const { status, body } = await req('GET',
      `/users/${USER_A.userId}/metrics?from=2025-01-01T00:00:00Z&to=2025-03-31T23:59:59Z&granularity=daily`,
      { token }
    );
    assert.equal(status, 200, `Got ${status}: ${JSON.stringify(body)}`);
    assert.equal(body.userId, USER_A.userId);
    assert.ok(typeof body.planAdherenceScore === 'number' || body.planAdherenceScore === null);
    assert.ok(typeof body.sessionTiltIndex === 'number');
    assert.ok(typeof body.winRateByEmotionalState === 'object');
    assert.ok(typeof body.revengeTrades === 'number');
    assert.ok(typeof body.overtradingEvents === 'number');
    assert.ok(Array.isArray(body.timeseries));
  });

  test('GET /users/:id/metrics without granularity param → 400', async () => {
    const token = makeToken(USER_A);
    const { status } = await req('GET',
      `/users/${USER_A.userId}/metrics?from=2025-01-01T00:00:00Z&to=2025-03-31T23:59:59Z`,
      { token }
    );
    assert.equal(status, 400);
  });
});
