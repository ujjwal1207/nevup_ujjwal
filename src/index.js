const Fastify = require('fastify');
const cors = require('@fastify/cors');

const logger = require('./logger');
const { runMigrations } = require('./db');
const { ensureStreamGroup } = require('./db/redis');
const { registerLoggingHooks } = require('./middleware/logging');
const { tradesRoutes } = require('./routes/trades');
const { sessionsRoutes } = require('./routes/sessions');
const { usersRoutes } = require('./routes/users');
const { healthRoute } = require('./routes/health');

const PORT = parseInt(process.env.PORT || '4000', 10);

async function buildApp() {
  const app = Fastify({ logger: false, trustProxy: true });

  await app.register(cors, {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  registerLoggingHooks(app);
  await app.register(tradesRoutes);
  await app.register(sessionsRoutes);
  await app.register(usersRoutes);
  await app.register(healthRoute);

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: 'NOT_FOUND',
      message: `Route ${request.method} ${request.url} not found.`,
      traceId: request.traceId || 'unknown',
    });
  });

  app.setErrorHandler((err, request, reply) => {
    logger.error({ err, traceId: request.traceId }, 'Unhandled error');
    reply.code(err.statusCode || 500).send({
      error: 'INTERNAL_ERROR',
      message: err.message || 'An unexpected error occurred.',
      traceId: request.traceId || 'unknown',
    });
  });

  return app;
}

async function main() {
  logger.info('NevUp backend starting...');
  await runMigrations();
  logger.info('Migrations done');
  await ensureStreamGroup();
  logger.info('Redis stream group ready');

  // Log trade count (seed already done externally)
  const { pool } = require('./db');
  const res = await pool.query('SELECT COUNT(*) as cnt FROM trades');
  logger.info({ tradeCount: parseInt(res.rows[0].cnt) }, 'Trades in DB');

  const app = await buildApp();
  await app.listen({ port: PORT, host: '0.0.0.0' });
  logger.info({ port: PORT }, `NevUp API running on port ${PORT}`);
}

main().catch(err => {
  logger.error({ err }, 'Failed to start server');
  process.exit(1);
});
