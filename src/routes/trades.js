const { v4: uuidv4 } = require('uuid');
const { pool } = require('../db');
const { publishTradeEvent } = require('../db/redis');
const { authenticate, enforceTenancy } = require('../middleware/auth');
const logger = require('../logger');

async function tradesRoutes(fastify) {
  /**
   * POST /trades
   * Idempotent on tradeId. Duplicate = 200 with existing record.
   */
  fastify.post('/trades', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    const { traceId, jwtPayload } = request;
    const {
      tradeId, userId, sessionId, asset, assetClass, direction,
      entryPrice, exitPrice, quantity, entryAt, exitAt, status,
      planAdherence, emotionalState, entryRationale,
    } = request.body;

    // Validate required fields
    if (!tradeId || !userId || !sessionId || !asset || !assetClass || !direction ||
        entryPrice == null || quantity == null || !entryAt || !status) {
      return reply.code(400).send({
        error: 'INVALID_REQUEST',
        message: 'Missing required fields.',
        traceId,
      });
    }

    // Tenancy: jwt.sub must equal userId in body
    if (jwtPayload.sub !== userId) {
      return reply.code(403).send({
        error: 'FORBIDDEN',
        message: 'Cross-tenant access denied.',
        traceId,
      });
    }

    const client = await pool.connect();
    try {
      // Upsert trader (may already exist from seed)
      await client.query(`
        INSERT INTO traders(user_id, trader_name) VALUES ($1, $2)
        ON CONFLICT (user_id) DO NOTHING
      `, [userId, jwtPayload.name || 'Unknown']);

      // Upsert session (may already exist)
      await client.query(`
        INSERT INTO sessions(session_id, user_id, started_at) VALUES ($1, $2, $3)
        ON CONFLICT (session_id) DO NOTHING
      `, [sessionId, userId, entryAt]);

      // Idempotency check: if tradeId already exists, return existing record
      const existing = await client.query(
        'SELECT * FROM trades WHERE trade_id = $1', [tradeId]
      );
      if (existing.rows.length > 0) {
        return reply.code(200).send(formatTrade(existing.rows[0]));
      }

      // Compute P&L and outcome for closed trades
      let pnl = null;
      let outcome = null;
      let revengeFlag = false;

      if (status === 'closed' && exitPrice != null) {
        const qty = parseFloat(quantity);
        const entry = parseFloat(entryPrice);
        const exit = parseFloat(exitPrice);
        pnl = direction === 'long'
          ? parseFloat(((exit - entry) * qty).toFixed(8))
          : parseFloat(((entry - exit) * qty).toFixed(8));
        outcome = pnl >= 0 ? 'win' : 'loss';
      }

      // Revenge trade flag: check last losing close for this user
      if (entryAt && (emotionalState === 'anxious' || emotionalState === 'fearful')) {
        const lastLoss = await client.query(`
          SELECT exit_at FROM trades
          WHERE user_id = $1 AND status = 'closed' AND outcome = 'loss'
            AND exit_at < $2
          ORDER BY exit_at DESC LIMIT 1
        `, [userId, entryAt]);

        if (lastLoss.rows.length > 0) {
          const diffSeconds = (new Date(entryAt) - new Date(lastLoss.rows[0].exit_at)) / 1000;
          if (diffSeconds >= 0 && diffSeconds <= 90) {
            revengeFlag = true;
          }
        }
      }

      const result = await client.query(`
        INSERT INTO trades (
          trade_id, user_id, session_id, asset, asset_class, direction,
          entry_price, exit_price, quantity, entry_at, exit_at, status,
          plan_adherence, emotional_state, entry_rationale,
          revenge_flag, outcome, pnl
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
        RETURNING *
      `, [
        tradeId, userId, sessionId, asset, assetClass, direction,
        entryPrice, exitPrice || null, quantity, entryAt, exitAt || null, status,
        planAdherence || null, emotionalState || null, entryRationale || null,
        revengeFlag, outcome, pnl,
      ]);

      const trade = result.rows[0];

      // Publish to Redis Streams for async metric computation (non-blocking)
      publishTradeEvent('TRADE_CREATED', {
        tradeId: trade.trade_id,
        userId: trade.user_id,
        sessionId: trade.session_id,
        status: trade.status,
        outcome: trade.outcome,
        emotionalState: trade.emotional_state,
        revengeFlag: trade.revenge_flag,
        entryAt: trade.entry_at,
        exitAt: trade.exit_at,
        planAdherence: trade.plan_adherence,
      }).catch(err => logger.error({ err, traceId }, 'Failed to publish trade event'));

      return reply.code(200).send(formatTrade(trade));
    } catch (err) {
      logger.error({ err, traceId }, 'Error creating trade');
      return reply.code(500).send({ error: 'INTERNAL_ERROR', message: err.message, traceId });
    } finally {
      client.release();
    }
  });

  /**
   * GET /trades/:tradeId
   * Returns single trade. Enforces tenancy via trade.user_id vs jwt.sub.
   */
  fastify.get('/trades/:tradeId', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    const { traceId, jwtPayload } = request;
    const { tradeId } = request.params;

    try {
      const result = await pool.query(
        'SELECT * FROM trades WHERE trade_id = $1', [tradeId]
      );
      if (result.rows.length === 0) {
        return reply.code(404).send({
          error: 'TRADE_NOT_FOUND',
          message: 'Trade with the given tradeId does not exist.',
          traceId,
        });
      }
      const trade = result.rows[0];
      // Tenancy check on the trade's owner
      if (trade.user_id !== jwtPayload.sub) {
        return reply.code(403).send({
          error: 'FORBIDDEN',
          message: 'Cross-tenant access denied.',
          traceId,
        });
      }
      return reply.code(200).send(formatTrade(trade));
    } catch (err) {
      logger.error({ err, traceId }, 'Error fetching trade');
      return reply.code(500).send({ error: 'INTERNAL_ERROR', message: err.message, traceId });
    }
  });
}

function formatTrade(row) {
  return {
    tradeId: row.trade_id,
    userId: row.user_id,
    sessionId: row.session_id,
    asset: row.asset,
    assetClass: row.asset_class,
    direction: row.direction,
    entryPrice: parseFloat(row.entry_price),
    exitPrice: row.exit_price != null ? parseFloat(row.exit_price) : null,
    quantity: parseFloat(row.quantity),
    entryAt: row.entry_at,
    exitAt: row.exit_at || null,
    status: row.status,
    planAdherence: row.plan_adherence,
    emotionalState: row.emotional_state,
    entryRationale: row.entry_rationale,
    revengeFlag: row.revenge_flag,
    outcome: row.outcome,
    pnl: row.pnl != null ? parseFloat(row.pnl) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

module.exports = { tradesRoutes, formatTrade };
