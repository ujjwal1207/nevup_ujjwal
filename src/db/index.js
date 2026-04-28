const { Pool } = require('pg');
const logger = require('../logger');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Unexpected DB pool error');
});

async function runMigrations() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Traders table
    await client.query(`
      CREATE TABLE IF NOT EXISTS traders (
        user_id UUID PRIMARY KEY,
        trader_name TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Sessions table
    await client.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id UUID PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES traders(user_id),
        started_at TIMESTAMPTZ,
        ended_at TIMESTAMPTZ,
        notes TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Trades table — canonical schema
    await client.query(`
      CREATE TABLE IF NOT EXISTS trades (
        trade_id UUID PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES traders(user_id),
        session_id UUID NOT NULL REFERENCES sessions(session_id),
        asset TEXT NOT NULL,
        asset_class TEXT NOT NULL CHECK (asset_class IN ('equity','crypto','forex')),
        direction TEXT NOT NULL CHECK (direction IN ('long','short')),
        entry_price NUMERIC(18,8) NOT NULL,
        exit_price NUMERIC(18,8),
        quantity NUMERIC(18,8) NOT NULL,
        entry_at TIMESTAMPTZ NOT NULL,
        exit_at TIMESTAMPTZ,
        status TEXT NOT NULL CHECK (status IN ('open','closed','cancelled')),
        plan_adherence INT CHECK (plan_adherence BETWEEN 1 AND 5),
        emotional_state TEXT CHECK (emotional_state IN ('calm','anxious','greedy','fearful','neutral')),
        entry_rationale TEXT CHECK (char_length(entry_rationale) <= 500),
        revenge_flag BOOLEAN NOT NULL DEFAULT false,
        outcome TEXT CHECK (outcome IN ('win','loss')),
        pnl NUMERIC(18,8),
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Behavioral metrics table (computed async)
    await client.query(`
      CREATE TABLE IF NOT EXISTS behavioral_metrics (
        id BIGSERIAL PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES traders(user_id),
        session_id UUID REFERENCES sessions(session_id),
        metric_type TEXT NOT NULL,
        metric_value JSONB NOT NULL,
        computed_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Win rate by emotional state (denormalized for fast reads)
    await client.query(`
      CREATE TABLE IF NOT EXISTS win_rate_by_emotion (
        user_id UUID NOT NULL REFERENCES traders(user_id),
        emotional_state TEXT NOT NULL,
        wins INT NOT NULL DEFAULT 0,
        losses INT NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, emotional_state)
      )
    `);

    // Overtrading events table
    await client.query(`
      CREATE TABLE IF NOT EXISTS overtrading_events (
        id BIGSERIAL PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES traders(user_id),
        window_start TIMESTAMPTZ NOT NULL,
        window_end TIMESTAMPTZ NOT NULL,
        trade_count INT NOT NULL,
        emitted_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Debriefs table
    await client.query(`
      CREATE TABLE IF NOT EXISTS debriefs (
        debrief_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        session_id UUID NOT NULL REFERENCES sessions(session_id),
        user_id UUID NOT NULL REFERENCES traders(user_id),
        overall_mood TEXT CHECK (overall_mood IN ('calm','anxious','greedy','fearful','neutral')),
        key_mistake TEXT CHECK (char_length(key_mistake) <= 1000),
        key_lesson TEXT CHECK (char_length(key_lesson) <= 1000),
        plan_adherence_rating INT CHECK (plan_adherence_rating BETWEEN 1 AND 5),
        will_review_tomorrow BOOLEAN DEFAULT false,
        saved_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Critical indexes for p95 <= 200ms on metrics queries
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trades_user_entry ON trades(user_id, entry_at);
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trades_session ON trades(session_id);
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trades_user_status ON trades(user_id, status, exit_at);
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trades_emotional ON trades(user_id, emotional_state, status);
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_trades_revenge ON trades(user_id, revenge_flag, entry_at);
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_overtrading_user ON overtrading_events(user_id, window_start);
    `);

    await client.query('COMMIT');
    logger.info('Migrations completed successfully');
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error({ err }, 'Migration failed');
    throw err;
  } finally {
    client.release();
  }
}

async function getDbConnectionState() {
  try {
    await pool.query('SELECT 1');
    return 'connected';
  } catch {
    return 'disconnected';
  }
}

module.exports = { pool, runMigrations, getDbConnectionState };
