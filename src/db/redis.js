const Redis = require('ioredis');
const logger = require('../logger');

let redis;

function getRedis() {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    redis.on('error', (err) => logger.error({ err }, 'Redis error'));
    redis.on('connect', () => logger.info('Redis connected'));
  }
  return redis;
}

const TRADE_EVENTS_STREAM = 'nevup:trade_events';
const CONSUMER_GROUP = 'metrics_workers';
const CONSUMER_NAME = `worker_${process.pid}`;

async function ensureStreamGroup() {
  const r = getRedis();
  try {
    await r.xgroup('CREATE', TRADE_EVENTS_STREAM, CONSUMER_GROUP, '0', 'MKSTREAM');
  } catch (err) {
    // BUSYGROUP = already exists, ignore
    if (!err.message.includes('BUSYGROUP')) throw err;
  }
}

async function publishTradeEvent(eventType, payload) {
  const r = getRedis();
  await r.xadd(
    TRADE_EVENTS_STREAM,
    '*',
    'type', eventType,
    'payload', JSON.stringify(payload)
  );
}

async function getQueueLag() {
  try {
    const r = getRedis();
    const info = await r.xinfo('GROUPS', TRADE_EVENTS_STREAM);
    // info is an array of group info arrays
    for (let i = 0; i < info.length; i += 1) {
      const group = info[i];
      // parse the flat array format from ioredis
      if (Array.isArray(group)) {
        const nameIdx = group.indexOf('name');
        const lagIdx = group.indexOf('lag');
        if (nameIdx !== -1 && group[nameIdx + 1] === CONSUMER_GROUP && lagIdx !== -1) {
          return parseInt(group[lagIdx + 1], 10) || 0;
        }
      }
    }
    return 0;
  } catch {
    return 0;
  }
}

module.exports = {
  getRedis,
  ensureStreamGroup,
  publishTradeEvent,
  getQueueLag,
  TRADE_EVENTS_STREAM,
  CONSUMER_GROUP,
  CONSUMER_NAME,
};
