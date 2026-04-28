const { pool } = require('../db');
const { authenticate, enforceTenancy } = require('../middleware/auth');
const logger = require('../logger');

async function usersRoutes(fastify) {
  /**
   * GET /users/:userId/metrics
   * Behavioral metrics timeseries with date range + granularity.
   * p95 <= 200ms enforced via indexes on (user_id, entry_at).
   */
  fastify.get('/users/:userId/metrics', {
    preHandler: [authenticate, enforceTenancy],
  }, async (request, reply) => {
    const { traceId } = request;
    const { userId } = request.params;
    const { from, to, granularity } = request.query;

    if (!from || !to || !granularity) {
      return reply.code(400).send({
        error: 'INVALID_REQUEST',
        message: 'from, to, and granularity are required.',
        traceId,
      });
    }
    if (!['hourly', 'daily', 'rolling30d'].includes(granularity)) {
      return reply.code(400).send({
        error: 'INVALID_REQUEST',
        message: 'granularity must be hourly, daily, or rolling30d.',
        traceId,
      });
    }

    try {
      // 1. Plan adherence score - rolling 10-trade average
      const adherenceRes = await pool.query(`
        SELECT AVG(plan_adherence) as score
        FROM (
          SELECT plan_adherence FROM trades
          WHERE user_id = $1 AND status = 'closed'
            AND plan_adherence IS NOT NULL
            AND entry_at BETWEEN $2 AND $3
          ORDER BY entry_at DESC LIMIT 10
        ) sub
      `, [userId, from, to]);

      const planAdherenceScore = adherenceRes.rows[0]?.score
        ? parseFloat(parseFloat(adherenceRes.rows[0].score).toFixed(2))
        : null;

      // 2. Session tilt index - ratio of loss-following trades to total in period
      const tiltRes = await pool.query(`
        WITH ordered AS (
          SELECT trade_id, session_id, outcome, entry_at,
            LAG(outcome) OVER (PARTITION BY user_id, session_id ORDER BY entry_at) as prev_outcome
          FROM trades
          WHERE user_id = $1 AND status = 'closed'
            AND entry_at BETWEEN $2 AND $3
        )
        SELECT
          COUNT(*) FILTER (WHERE prev_outcome = 'loss') as loss_following,
          COUNT(*) as total
        FROM ordered
      `, [userId, from, to]);

      const tiltRow = tiltRes.rows[0];
      const sessionTiltIndex = tiltRow.total > 0
        ? parseFloat((parseInt(tiltRow.loss_following) / parseInt(tiltRow.total)).toFixed(4))
        : 0;

      // 3. Win rate by emotional state
      const emotionRes = await pool.query(`
        SELECT emotional_state,
          COUNT(*) FILTER (WHERE outcome = 'win') as wins,
          COUNT(*) FILTER (WHERE outcome = 'loss') as losses
        FROM trades
        WHERE user_id = $1 AND status = 'closed'
          AND emotional_state IS NOT NULL
          AND entry_at BETWEEN $2 AND $3
        GROUP BY emotional_state
      `, [userId, from, to]);

      const winRateByEmotionalState = {};
      for (const row of emotionRes.rows) {
        const w = parseInt(row.wins);
        const l = parseInt(row.losses);
        winRateByEmotionalState[row.emotional_state] = {
          wins: w,
          losses: l,
          winRate: (w + l) > 0 ? parseFloat((w / (w + l)).toFixed(4)) : 0,
        };
      }

      // 4. Revenge trade count
      const revengeRes = await pool.query(`
        SELECT COUNT(*) as count FROM trades
        WHERE user_id = $1 AND revenge_flag = true
          AND entry_at BETWEEN $2 AND $3
      `, [userId, from, to]);
      const revengeTrades = parseInt(revengeRes.rows[0].count);

      // 5. Overtrading events count
      const overtradingRes = await pool.query(`
        SELECT COUNT(*) as count FROM overtrading_events
        WHERE user_id = $1
          AND window_start BETWEEN $2 AND $3
      `, [userId, from, to]);
      const overtradingEvents = parseInt(overtradingRes.rows[0].count);

      // 6. Timeseries bucketed by granularity
      const bucketExpr = granularity === 'hourly'
        ? "date_trunc('hour', entry_at)"
        : granularity === 'daily'
        ? "date_trunc('day', entry_at)"
        : "date_trunc('day', entry_at)"; // rolling30d uses daily buckets

      const timeseriesRes = await pool.query(`
        SELECT
          ${bucketExpr} as bucket,
          COUNT(*) as trade_count,
          COUNT(*) FILTER (WHERE outcome = 'win')::float /
            NULLIF(COUNT(*) FILTER (WHERE outcome IS NOT NULL), 0) as win_rate,
          COALESCE(SUM(pnl), 0) as pnl,
          AVG(plan_adherence) as avg_plan_adherence
        FROM trades
        WHERE user_id = $1
          AND entry_at BETWEEN $2 AND $3
          AND status = 'closed'
        GROUP BY 1
        ORDER BY 1 ASC
      `, [userId, from, to]);

      const timeseries = timeseriesRes.rows.map(row => ({
        bucket: row.bucket,
        tradeCount: parseInt(row.trade_count),
        winRate: row.win_rate != null ? parseFloat(parseFloat(row.win_rate).toFixed(4)) : null,
        pnl: parseFloat(parseFloat(row.pnl).toFixed(8)),
        avgPlanAdherence: row.avg_plan_adherence
          ? parseFloat(parseFloat(row.avg_plan_adherence).toFixed(2))
          : null,
      }));

      return reply.code(200).send({
        userId,
        granularity,
        from,
        to,
        planAdherenceScore,
        sessionTiltIndex,
        winRateByEmotionalState,
        revengeTrades,
        overtradingEvents,
        timeseries,
      });
    } catch (err) {
      logger.error({ err, traceId }, 'Error computing metrics');
      return reply.code(500).send({ error: 'INTERNAL_ERROR', message: err.message, traceId });
    }
  });

  /**
   * GET /users/:userId/profile
   * Behavioral profile with dominant pathologies and evidence.
   */
  fastify.get('/users/:userId/profile', {
    preHandler: [authenticate, enforceTenancy],
  }, async (request, reply) => {
    const { traceId } = request;
    const { userId } = request.params;

    try {
      // Revenge trading evidence
      const revengeRes = await pool.query(`
        SELECT trade_id, session_id FROM trades
        WHERE user_id = $1 AND revenge_flag = true
        ORDER BY entry_at ASC
      `, [userId]);

      // Win rate per emotional state for strengths
      const emotionRes = await pool.query(`
        SELECT emotional_state,
          COUNT(*) FILTER (WHERE outcome = 'win') as wins,
          COUNT(*) FILTER (WHERE outcome = 'loss') as losses
        FROM trades
        WHERE user_id = $1 AND status = 'closed' AND emotional_state IS NOT NULL
        GROUP BY emotional_state
      `, [userId]);

      // Peak performance window (hour of day with best win rate)
      const peakRes = await pool.query(`
        SELECT EXTRACT(HOUR FROM entry_at AT TIME ZONE 'UTC') as hour,
          COUNT(*) FILTER (WHERE outcome = 'win')::float /
            NULLIF(COUNT(*) FILTER (WHERE outcome IS NOT NULL), 0) as win_rate,
          COUNT(*) as cnt
        FROM trades
        WHERE user_id = $1 AND status = 'closed'
        GROUP BY 1
        HAVING COUNT(*) >= 3
        ORDER BY win_rate DESC NULLS LAST
        LIMIT 1
      `, [userId]);

      // Session tilt evidence
      const tiltSessionsRes = await pool.query(`
        WITH ordered AS (
          SELECT session_id, outcome,
            LAG(outcome) OVER (PARTITION BY session_id ORDER BY entry_at) as prev_outcome
          FROM trades WHERE user_id = $1 AND status = 'closed'
        )
        SELECT DISTINCT session_id
        FROM ordered WHERE prev_outcome = 'loss'
      `, [userId]);

      const pathologies = [];

      if (revengeRes.rows.length > 0) {
        pathologies.push({
          pathology: 'revenge_trading',
          confidence: Math.min(0.5 + revengeRes.rows.length * 0.1, 0.99),
          evidenceSessions: [...new Set(revengeRes.rows.map(r => r.session_id))],
          evidenceTrades: revengeRes.rows.map(r => r.trade_id),
        });
      }

      if (tiltSessionsRes.rows.length >= 2) {
        pathologies.push({
          pathology: 'session_tilt',
          confidence: Math.min(0.4 + tiltSessionsRes.rows.length * 0.08, 0.95),
          evidenceSessions: tiltSessionsRes.rows.map(r => r.session_id),
          evidenceTrades: [],
        });
      }

      // Strengths: emotional states with win rate >= 0.6
      const strengths = emotionRes.rows
        .filter(r => {
          const w = parseInt(r.wins), l = parseInt(r.losses);
          return (w + l) > 0 && (w / (w + l)) >= 0.6;
        })
        .map(r => `High win rate trading in ${r.emotional_state} emotional state`);

      let peakPerformanceWindow = null;
      if (peakRes.rows.length > 0) {
        const h = parseInt(peakRes.rows[0].hour);
        peakPerformanceWindow = {
          startHour: h,
          endHour: (h + 1) % 24,
          winRate: parseFloat(parseFloat(peakRes.rows[0].win_rate).toFixed(4)),
        };
      }

      return reply.code(200).send({
        userId,
        generatedAt: new Date().toISOString(),
        dominantPathologies: pathologies,
        strengths,
        peakPerformanceWindow,
      });
    } catch (err) {
      logger.error({ err, traceId }, 'Error generating profile');
      return reply.code(500).send({ error: 'INTERNAL_ERROR', message: err.message, traceId });
    }
  });
}

module.exports = { usersRoutes };
