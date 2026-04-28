/**
 * Metrics Worker - runs as separate process
 * Consumes trade events from Redis Streams and computes all 5 behavioral metrics:
 * 1. Plan Adherence Score (rolling 10-trade average)
 * 2. Revenge Trade Flag (set on write path, tracked here)
 * 3. Session Tilt Index (ratio of loss-following trades per session)
 * 4. Win Rate by Emotional State (per-user running counts)
 * 5. Overtrading Detector (>10 trades in 30-min sliding window → emit event)
 */
require('../logger'); // init logger
const { pool, runMigrations } = require('../db');
const {
  getRedis,
  ensureStreamGroup,
  TRADE_EVENTS_STREAM,
  CONSUMER_GROUP,
  CONSUMER_NAME,
} = require('../db/redis');
const logger = require('../logger');

const BLOCK_MS = 2000;
const BATCH_SIZE = 50;

async function processEvent(event) {
  const { type, payload: rawPayload } = event;
  const payload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;

  if (type !== 'TRADE_CREATED') return;

  const { userId, sessionId, status, outcome, emotionalState, planAdherence, entryAt } = payload;

  if (status !== 'closed') return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Metric 4: Win Rate by Emotional State - update running counts
    if (emotionalState && outcome) {
      const col = outcome === 'win' ? 'wins' : 'losses';
      await client.query(`
        INSERT INTO win_rate_by_emotion (user_id, emotional_state, wins, losses)
        VALUES ($1, $2,
          ${col === 'wins' ? 1 : 0},
          ${col === 'losses' ? 1 : 0}
        )
        ON CONFLICT (user_id, emotional_state)
        DO UPDATE SET ${col} = win_rate_by_emotion.${col} + 1
      `, [userId, emotionalState]);
    }

    // Metric 3: Session Tilt Index — recompute for session
    const tiltRes = await client.query(`
      WITH ordered AS (
        SELECT outcome,
          LAG(outcome) OVER (ORDER BY entry_at) as prev_outcome
        FROM trades
        WHERE session_id = $1 AND status = 'closed'
      )
      SELECT
        COUNT(*) FILTER (WHERE prev_outcome = 'loss')::float /
          NULLIF(COUNT(*), 0) as tilt_index
      FROM ordered
    `, [sessionId]);

    const tiltIndex = parseFloat(tiltRes.rows[0]?.tilt_index || 0);

    await client.query(`
      INSERT INTO behavioral_metrics (user_id, session_id, metric_type, metric_value)
      VALUES ($1, $2, 'session_tilt_index', $3)
    `, [userId, sessionId, JSON.stringify({ value: tiltIndex, computedAt: new Date().toISOString() })]);

    // Metric 1: Plan Adherence Score — rolling 10-trade average
    if (planAdherence != null) {
      const adherenceRes = await client.query(`
        SELECT AVG(plan_adherence) as score FROM (
          SELECT plan_adherence FROM trades
          WHERE user_id = $1 AND status = 'closed' AND plan_adherence IS NOT NULL
          ORDER BY exit_at DESC NULLS LAST LIMIT 10
        ) sub
      `, [userId]);

      const score = parseFloat(parseFloat(adherenceRes.rows[0]?.score || 0).toFixed(2));
      await client.query(`
        INSERT INTO behavioral_metrics (user_id, metric_type, metric_value)
        VALUES ($1, 'plan_adherence_score', $2)
      `, [userId, JSON.stringify({ value: score, computedAt: new Date().toISOString() })]);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err, userId, sessionId }, 'Error computing metrics');
    throw err;
  } finally {
    client.release();
  }

  // Metric 5: Overtrading Detector — sliding 30-min window (non-blocking, runs after commit)
  checkOvertradingAsync(userId, entryAt).catch(err =>
    logger.error({ err, userId }, 'Overtrading check error')
  );
}

async function checkOvertradingAsync(userId, entryAt) {
  if (!entryAt) return;
  const windowStart = new Date(new Date(entryAt).getTime() - 30 * 60 * 1000).toISOString();
  const windowEnd = entryAt;

  const res = await pool.query(`
    SELECT COUNT(*) as cnt FROM trades
    WHERE user_id = $1
      AND entry_at BETWEEN $2 AND $3
  `, [userId, windowStart, windowEnd]);

  const count = parseInt(res.rows[0].cnt);
  if (count > 10) {
    // Deduplicate: don't emit if we already emitted for this window
    const existing = await pool.query(`
      SELECT id FROM overtrading_events
      WHERE user_id = $1
        AND window_start = $2 AND window_end = $3
    `, [userId, windowStart, windowEnd]);

    if (existing.rows.length === 0) {
      await pool.query(`
        INSERT INTO overtrading_events (user_id, window_start, window_end, trade_count)
        VALUES ($1, $2, $3, $4)
      `, [userId, windowStart, windowEnd, count]);
      logger.warn({ userId, count, windowStart, windowEnd }, 'Overtrading event emitted');
    }
  }
}

async function main() {
  logger.info('Metrics worker starting...');

  // Wait for DB
  let retries = 0;
  while (retries < 20) {
    try {
      await pool.query('SELECT 1');
      break;
    } catch {
      retries++;
      logger.info(`Waiting for DB... attempt ${retries}`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  await runMigrations();
  await ensureStreamGroup();

  const redis = getRedis();
  logger.info('Metrics worker ready, consuming Redis Streams...');

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const results = await redis.xreadgroup(
        'GROUP', CONSUMER_GROUP, CONSUMER_NAME,
        'COUNT', BATCH_SIZE,
        'BLOCK', BLOCK_MS,
        'STREAMS', TRADE_EVENTS_STREAM, '>'
      );

      if (!results) continue;

      for (const [, messages] of results) {
        for (const [msgId, fields] of messages) {
          const event = {};
          for (let i = 0; i < fields.length; i += 2) {
            event[fields[i]] = fields[i + 1];
          }
          try {
            await processEvent(event);
            await redis.xack(TRADE_EVENTS_STREAM, CONSUMER_GROUP, msgId);
          } catch (err) {
            logger.error({ err, msgId }, 'Failed to process event, leaving in stream for retry');
          }
        }
      }
    } catch (err) {
      if (err.message?.includes('NOGROUP')) {
        await ensureStreamGroup();
      } else {
        logger.error({ err }, 'Redis stream read error');
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }
}

main().catch(err => {
  logger.error({ err }, 'Worker crashed');
  process.exit(1);
});
