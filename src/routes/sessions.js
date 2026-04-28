const { v4: uuidv4 } = require('uuid');
const { pool } = require('../db');
const { authenticate } = require('../middleware/auth');
const { formatTrade } = require('./trades');
const logger = require('../logger');

async function sessionsRoutes(fastify) {
  /**
   * GET /sessions/:sessionId
   * Returns session summary + all trades. Enforces tenancy.
   */
  fastify.get('/sessions/:sessionId', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    const { traceId, jwtPayload } = request;
    const { sessionId } = request.params;

    try {
      const sessionRes = await pool.query(
        'SELECT * FROM sessions WHERE session_id = $1', [sessionId]
      );
      if (sessionRes.rows.length === 0) {
        return reply.code(404).send({
          error: 'SESSION_NOT_FOUND',
          message: 'Session does not exist.',
          traceId,
        });
      }
      const session = sessionRes.rows[0];
      // Tenancy check
      if (session.user_id !== jwtPayload.sub) {
        return reply.code(403).send({
          error: 'FORBIDDEN',
          message: 'Cross-tenant access denied.',
          traceId,
        });
      }

      const tradesRes = await pool.query(
        'SELECT * FROM trades WHERE session_id = $1 ORDER BY entry_at ASC', [sessionId]
      );
      const trades = tradesRes.rows;
      const closedTrades = trades.filter(t => t.status === 'closed' && t.outcome);
      const wins = closedTrades.filter(t => t.outcome === 'win').length;
      const winRate = closedTrades.length > 0 ? wins / closedTrades.length : 0;
      const totalPnl = trades.reduce((sum, t) => sum + (parseFloat(t.pnl) || 0), 0);

      return reply.code(200).send({
        sessionId: session.session_id,
        userId: session.user_id,
        date: session.started_at,
        notes: session.notes || null,
        tradeCount: trades.length,
        winRate: parseFloat(winRate.toFixed(4)),
        totalPnl: parseFloat(totalPnl.toFixed(8)),
        trades: trades.map(formatTrade),
      });
    } catch (err) {
      logger.error({ err, traceId }, 'Error fetching session');
      return reply.code(500).send({ error: 'INTERNAL_ERROR', message: err.message, traceId });
    }
  });

  /**
   * POST /sessions/:sessionId/debrief
   * Submit post-session debrief answers.
   */
  fastify.post('/sessions/:sessionId/debrief', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    const { traceId, jwtPayload } = request;
    const { sessionId } = request.params;
    const { overallMood, keyMistake, keyLesson, planAdherenceRating, willReviewTomorrow } = request.body;

    if (!overallMood || planAdherenceRating == null) {
      return reply.code(400).send({
        error: 'INVALID_REQUEST',
        message: 'overallMood and planAdherenceRating are required.',
        traceId,
      });
    }

    try {
      const sessionRes = await pool.query(
        'SELECT user_id FROM sessions WHERE session_id = $1', [sessionId]
      );
      if (sessionRes.rows.length === 0) {
        return reply.code(404).send({ error: 'SESSION_NOT_FOUND', message: 'Session not found.', traceId });
      }
      if (sessionRes.rows[0].user_id !== jwtPayload.sub) {
        return reply.code(403).send({ error: 'FORBIDDEN', message: 'Cross-tenant access denied.', traceId });
      }

      const result = await pool.query(`
        INSERT INTO debriefs (session_id, user_id, overall_mood, key_mistake, key_lesson, plan_adherence_rating, will_review_tomorrow)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING debrief_id, session_id, saved_at
      `, [sessionId, jwtPayload.sub, overallMood, keyMistake || null, keyLesson || null,
          planAdherenceRating, willReviewTomorrow ?? false]);

      const row = result.rows[0];
      return reply.code(201).send({
        debriefId: row.debrief_id,
        sessionId: row.session_id,
        savedAt: row.saved_at,
      });
    } catch (err) {
      logger.error({ err, traceId }, 'Error saving debrief');
      return reply.code(500).send({ error: 'INTERNAL_ERROR', message: err.message, traceId });
    }
  });

  /**
   * GET /sessions/:sessionId/coaching
   * SSE stream of coaching message tokens.
   */
  fastify.get('/sessions/:sessionId/coaching', {
    preHandler: [authenticate],
  }, async (request, reply) => {
    const { traceId, jwtPayload } = request;
    const { sessionId } = request.params;

    try {
      const sessionRes = await pool.query(
        'SELECT user_id FROM sessions WHERE session_id = $1', [sessionId]
      );
      if (sessionRes.rows.length === 0) {
        return reply.code(404).send({ error: 'SESSION_NOT_FOUND', message: 'Session not found.', traceId });
      }
      if (sessionRes.rows[0].user_id !== jwtPayload.sub) {
        return reply.code(403).send({ error: 'FORBIDDEN', message: 'Cross-tenant access denied.', traceId });
      }

      // Fetch session metrics for contextual coaching
      const tradesRes = await pool.query(
        'SELECT * FROM trades WHERE session_id = $1 ORDER BY entry_at ASC', [sessionId]
      );
      const trades = tradesRes.rows;
      const wins = trades.filter(t => t.outcome === 'win').length;
      const losses = trades.filter(t => t.outcome === 'loss').length;
      const revengeTrades = trades.filter(t => t.revenge_flag).length;

      const coachingTokens = generateCoachingTokens(wins, losses, revengeTrades, trades.length);

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });

      let index = 0;
      const fullMessage = coachingTokens.join('');

      const interval = setInterval(() => {
        if (index >= coachingTokens.length) {
          reply.raw.write(`event: done\ndata: ${JSON.stringify({ fullMessage })}\n\n`);
          clearInterval(interval);
          reply.raw.end();
          return;
        }
        reply.raw.write(`event: token\ndata: ${JSON.stringify({ token: coachingTokens[index], index })}\n\n`);
        index++;
      }, 50);

      request.socket.on('close', () => clearInterval(interval));
    } catch (err) {
      logger.error({ err, traceId }, 'Error streaming coaching');
      if (!reply.raw.headersSent) {
        return reply.code(500).send({ error: 'INTERNAL_ERROR', message: err.message, traceId });
      }
    }
  });
}

function generateCoachingTokens(wins, losses, revengeTrades, totalTrades) {
  const winRate = totalTrades > 0 ? ((wins / totalTrades) * 100).toFixed(0) : 0;
  let message = '';

  if (revengeTrades > 0) {
    message = `You opened ${revengeTrades} trade${revengeTrades > 1 ? 's' : ''} immediately after a loss while in an anxious or fearful state. These revenge entries rarely end well. Next session, pause for at least 5 minutes after any loss before re-entering the market. Your win rate this session was ${winRate}%.`;
  } else if (wins > losses) {
    message = `Strong session — ${wins} wins against ${losses} losses. Your win rate of ${winRate}% shows good discipline today. Keep reviewing your entry rationale consistency to maintain this edge.`;
  } else {
    message = `Tough session with ${losses} losses. The key is to review each trade's emotional state entry. Sessions with calm entries statistically outperform anxious ones. Tomorrow, start with your plan before the open.`;
  }

  // Tokenize into words for streaming effect
  return message.split(/(\s+)/).filter(t => t.length > 0);
}

module.exports = { sessionsRoutes };
