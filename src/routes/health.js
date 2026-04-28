const { getDbConnectionState } = require('../db');
const { getQueueLag } = require('../db/redis');

async function healthRoute(fastify) {
  fastify.get('/health', async (request, reply) => {
    const [dbConnection, queueLag] = await Promise.all([
      getDbConnectionState(),
      getQueueLag(),
    ]);

    const status = dbConnection === 'connected' ? 'ok' : 'degraded';

    return reply.code(200).send({
      status,
      dbConnection,
      queueLag,
      timestamp: new Date().toISOString(),
    });
  });
}

module.exports = { healthRoute };
