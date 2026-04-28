/**
 * Generate a test JWT token for any seed trader.
 * Usage: node scripts/genToken.js <userId> [name]
 * Example: node scripts/genToken.js f412f236-4edc-47a2-8f54-8763a6ed2ce8 "Alex Mercer"
 */
const crypto = require('crypto');

const SECRET = process.env.JWT_SECRET || '97791d4db2aa5f689c3cc39356ce35762f0a73aa70923039d8ef72a2840a1b02';

function base64url(str) {
  return Buffer.from(str).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function signJWT(payload) {
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', SECRET)
    .update(`${header}.${body}`).digest('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${header}.${body}.${sig}`;
}

const SEED_TRADERS = {
  'f412f236-4edc-47a2-8f54-8763a6ed2ce8': 'Alex Mercer',
  'fcd434aa-2201-4060-aeb2-f44c77aa0683': 'Jordan Lee',
  '84a6a3dd-f2d0-4167-960b-7319a6033d49': 'Sam Rivera',
  '4f2f0816-f350-4684-b6c3-29bbddbb1869': 'Casey Kim',
  '75076413-e8e8-44ac-861f-c7acb3902d6d': 'Morgan Bell',
  '8effb0f2-f16b-4b5f-87ab-7ffca376f309': 'Taylor Grant',
  '50dd1053-73b0-43c5-8d0f-d2af88c01451': 'Riley Stone',
  'af2cfc5e-c132-4989-9c12-2913f89271fb': 'Drew Patel',
  '9419073a-3d58-4ee6-a917-be2d40aecef2': 'Quinn Torres',
  'e84ea28c-e5a7-49ef-ac26-a873e32667bd': 'Avery Chen',
};

const userId = process.argv[2];
const name = process.argv[3] || SEED_TRADERS[userId] || 'Trader';

if (!userId) {
  console.log('Usage: node scripts/genToken.js <userId> [name]');
  console.log('\nSeed traders:');
  for (const [id, n] of Object.entries(SEED_TRADERS)) {
    console.log(`  ${id}  ${n}`);
  }
  process.exit(0);
}

const now = Math.floor(Date.now() / 1000);
const token = signJWT({ sub: userId, iat: now, exp: now + 86400, role: 'trader', name });

console.log('\nToken:');
console.log(token);
console.log('\nExport for k6:');
console.log(`export AUTH_TOKEN="${token}"`);
console.log(`export USER_ID="${userId}"`);
