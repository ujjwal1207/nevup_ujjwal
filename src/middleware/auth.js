const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const logger = require('../logger');

const JWT_SECRET = process.env.JWT_SECRET || '97791d4db2aa5f689c3cc39356ce35762f0a73aa70923039d8ef72a2840a1b02';

/**
 * Fastify preHandler: verifies JWT, attaches traceId + jwtPayload to request.
 * Returns 401 for missing/malformed/expired tokens.
 */
async function authenticate(request, reply) {
  const traceId = uuidv4();
  request.traceId = traceId;

  const authHeader = request.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    logger.warn({ traceId, statusCode: 401 }, 'Missing Authorization header');
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message: 'Authorization header required.',
      traceId,
    });
  }

  const token = authHeader.slice(7);
  try {
    const payload = jwt.verify(token, JWT_SECRET, {
      algorithms: ['HS256'],
      clockTolerance: 0, // 0 seconds skew tolerance
    });
    request.jwtPayload = payload;
  } catch (err) {
    const message = err.name === 'TokenExpiredError'
      ? 'Token expired.'
      : 'Invalid or malformed token.';
    logger.warn({ traceId, err: err.message, statusCode: 401 }, 'JWT verification failed');
    return reply.code(401).send({
      error: 'UNAUTHORIZED',
      message,
      traceId,
    });
  }
}

/**
 * Fastify preHandler: enforces row-level tenancy.
 * jwt.sub must equal the userId in the path param.
 * Always 403 on mismatch — never 404.
 */
async function enforceTenancy(request, reply) {
  const requestedUserId = request.params.userId;
  if (!requestedUserId) return; // no userId param on this route

  if (request.jwtPayload.sub !== requestedUserId) {
    logger.warn({
      traceId: request.traceId,
      jwtSub: request.jwtPayload.sub,
      requestedUserId,
      statusCode: 403,
    }, 'Cross-tenant access denied');
    return reply.code(403).send({
      error: 'FORBIDDEN',
      message: 'Cross-tenant access denied.',
      traceId: request.traceId,
    });
  }
}

module.exports = { authenticate, enforceTenancy };
