const { v4: uuidv4 } = require('uuid');
const logger = require('../logger');

function registerLoggingHooks(fastify) {
  fastify.addHook('onRequest', async (request) => {
    if (!request.traceId) request.traceId = uuidv4();
    request.startTime = Date.now();
  });

  fastify.addHook('onResponse', async (request, reply) => {
    const latency = Date.now() - (request.startTime || Date.now());
    const userId = request.jwtPayload?.sub || null;
    logger.info({
      traceId: request.traceId,
      userId,
      method: request.method,
      url: request.url,
      latency,
      statusCode: reply.statusCode,
    });
  });
}

module.exports = { registerLoggingHooks };
