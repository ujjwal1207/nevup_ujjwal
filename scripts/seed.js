/**
 * Seed script: loads nevup_seed_dataset.csv into the database.
 * Idempotent - safe to run multiple times.
 */
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse/sync');
const { pool } = require('../src/db');
const logger = require('../src/logger');

const CSV_PATH = process.env.SEED_CSV_PATH || path.join(__dirname, '../data/nevup_seed_dataset.csv');

async function seed() {
  logger.info({ csvPath: CSV_PATH }, 'Starting seed...');

  const raw = fs.readFileSync(CSV_PATH, 'utf8');
  const records = parse(raw, { columns: true, skip_empty_lines: true });

  logger.info({ count: records.length }, 'Parsed CSV records');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Collect unique traders
    const traders = new Map();
    const sessions = new Map();

    for (const r of records) {
      if (!traders.has(r.userId)) {
        traders.set(r.userId, r.traderName);
      }
      if (!sessions.has(r.sessionId)) {
        sessions.set(r.sessionId, { userId: r.userId, startedAt: r.entryAt });
      }
    }

    // Insert traders
    for (const [userId, name] of traders) {
      await client.query(`
        INSERT INTO traders (user_id, trader_name)
        VALUES ($1, $2)
        ON CONFLICT (user_id) DO NOTHING
      `, [userId, name]);
    }
    logger.info({ count: traders.size }, 'Traders seeded');

    // Insert sessions
    for (const [sessionId, { userId, startedAt }] of sessions) {
      await client.query(`
        INSERT INTO sessions (session_id, user_id, started_at)
        VALUES ($1, $2, $3)
        ON CONFLICT (session_id) DO NOTHING
      `, [sessionId, userId, startedAt]);
    }
    logger.info({ count: sessions.size }, 'Sessions seeded');

    // Insert trades
    let tradeCount = 0;
    for (const r of records) {
      const revengeFlag = r.revengeFlag === 'true' || r.revengeFlag === 'True' || r.revengeFlag === true;
      const planAdherence = r.planAdherence && r.planAdherence !== '' ? parseInt(r.planAdherence) : null;
      const emotionalState = r.emotionalState && r.emotionalState !== '' ? r.emotionalState : null;
      const entryRationale = r.entryRationale && r.entryRationale !== '' ? r.entryRationale.slice(0, 500) : null;
      const exitPrice = r.exitPrice && r.exitPrice !== '' ? parseFloat(r.exitPrice) : null;
      const exitAt = r.exitAt && r.exitAt !== '' ? r.exitAt : null;
      const pnl = r.pnl && r.pnl !== '' ? parseFloat(r.pnl) : null;
      const outcome = r.outcome && r.outcome !== '' ? r.outcome : null;

      await client.query(`
        INSERT INTO trades (
          trade_id, user_id, session_id, asset, asset_class, direction,
          entry_price, exit_price, quantity, entry_at, exit_at, status,
          plan_adherence, emotional_state, entry_rationale,
          revenge_flag, outcome, pnl
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
        ON CONFLICT (trade_id) DO NOTHING
      `, [
        r.tradeId, r.userId, r.sessionId, r.asset, r.assetClass, r.direction,
        parseFloat(r.entryPrice), exitPrice, parseFloat(r.quantity),
        r.entryAt, exitAt, r.status,
        planAdherence, emotionalState, entryRationale,
        revengeFlag, outcome, pnl,
      ]);
      tradeCount++;
    }

    // Seed win_rate_by_emotion from historical data
    await client.query(`
      INSERT INTO win_rate_by_emotion (user_id, emotional_state, wins, losses)
      SELECT
        user_id,
        emotional_state,
        COUNT(*) FILTER (WHERE outcome = 'win') as wins,
        COUNT(*) FILTER (WHERE outcome = 'loss') as losses
      FROM trades
      WHERE status = 'closed' AND emotional_state IS NOT NULL
      GROUP BY user_id, emotional_state
      ON CONFLICT (user_id, emotional_state) DO UPDATE SET
        wins = EXCLUDED.wins,
        losses = EXCLUDED.losses
    `);

    await client.query('COMMIT');
    logger.info({ tradeCount }, 'Seed completed successfully');
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err }, 'Seed failed');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

seed().catch(err => {
  console.error('Seed error:', err);
  process.exit(1);
});
