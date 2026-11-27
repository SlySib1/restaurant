const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const passwordParameters = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scrypt(password, salt, 64, passwordParameters);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

async function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || typeof encoded !== 'string') return false;
  const [algorithm, saltHex, hashHex, extra] = encoded.split('$');
  if (algorithm !== 'scrypt' || !saltHex || !hashHex || extra !== undefined ||
      !/^[0-9a-f]{32}$/i.test(saltHex) || !/^[0-9a-f]{128}$/i.test(hashHex)) {
    return false;
  }
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length, passwordParameters);
  return crypto.timingSafeEqual(actual, expected);
}

function requiredSecret(name) {
  const secret = process.env[name];
  if (!secret || Buffer.byteLength(secret) < 32) {
    const error = new Error(`${name} must be configured with at least 32 bytes.`);
    error.code = 'AUTH_CONFIGURATION_ERROR';
    throw error;
  }
  return secret;
}

function signJwt(payload, { expiresInSeconds = 900, audience = 'restaurant-api' } = {}) {
  const secret = requiredSecret('AUTH_JWT_SECRET');
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({
    ...payload,
    iss: 'restaurant-app',
    aud: audience,
    iat: now,
    exp: now + expiresInSeconds
  })).toString('base64url');
  const unsigned = `${header}.${body}`;
  const signature = crypto.createHmac('sha256', secret).update(unsigned).digest('base64url');
  return `${unsigned}.${signature}`;
}

function verifyJwt(token, { audience = 'restaurant-api' } = {}) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedPayload, signature] = parts;
  const unsigned = `${encodedHeader}.${encodedPayload}`;
  const expected = crypto.createHmac('sha256', requiredSecret('AUTH_JWT_SECRET'))
    .update(unsigned)
    .digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

  try {
    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    if (header.alg !== 'HS256' || header.typ !== 'JWT' ||
        payload.iss !== 'restaurant-app' || payload.aud !== audience ||
        !Number.isInteger(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000) ||
        typeof payload.sub !== 'string') {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function encryptionKey() {
  const encoded = process.env.AUTH_ENCRYPTION_KEY;
  if (!encoded) {
    const error = new Error('AUTH_ENCRYPTION_KEY must be configured as a base64-encoded 32-byte key.');
    error.code = 'AUTH_CONFIGURATION_ERROR';
    throw error;
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32) {
    const error = new Error('AUTH_ENCRYPTION_KEY must decode to exactly 32 bytes.');
    error.code = 'AUTH_CONFIGURATION_ERROR';
    throw error;
  }
  return key;
}

function validateAuthConfiguration() {
  requiredSecret('AUTH_JWT_SECRET');
  encryptionKey();
}

function encryptSecret(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptSecret(value) {
  if (typeof value !== 'string') throw new Error('Encrypted TOTP secret is missing.');
  const [version, ivText, tagText, encryptedText] = value.split('.');
  if (version !== 'v1' || !ivText || !tagText || !encryptedText) {
    throw new Error('Encrypted TOTP secret has an unsupported format.');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    encryptionKey(),
    Buffer.from(ivText, 'base64url')
  );
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedText, 'base64url')),
    decipher.final()
  ]).toString('utf8');
}

const base32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function encodeBase32(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += base32Alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += base32Alphabet[(value << (5 - bits)) & 31];
  return output;
}

function decodeBase32(value) {
  const normalized = value.replace(/=+$/g, '').toUpperCase();
  let bits = 0;
  let buffer = 0;
  const output = [];
  for (const character of normalized) {
    const index = base32Alphabet.indexOf(character);
    if (index < 0) throw new Error('Invalid base32 secret.');
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((buffer >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function generateTotpSecret() {
  return encodeBase32(crypto.randomBytes(20));
}

function totpCode(secret, timeStep) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(timeStep));
  const digest = crypto.createHmac('sha1', decodeBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1000000).padStart(6, '0');
}

function matchingTotpStep(secret, token, now = Date.now()) {
  if (typeof token !== 'string' || !/^\d{6}$/.test(token)) return null;
  const currentStep = Math.floor(now / 30000);
  for (let drift = -1; drift <= 1; drift += 1) {
    const expected = totpCode(secret, currentStep + drift);
    if (crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return currentStep + drift;
  }
  return null;
}

function verifyTotp(secret, token, now = Date.now()) {
  return matchingTotpStep(secret, token, now) !== null;
}

function totpUri(secret, email) {
  const issuer = encodeURIComponent('Restaurant App');
  const account = encodeURIComponent(email);
  return `otpauth://totp/${issuer}:${account}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}

function hasPermission(actor, permission) {
  return Boolean(actor?.permissions?.includes(permission));
}

function canManageOwnedResource(actor, resource, permission) {
  return hasPermission(actor, permission) &&
    (actor.roles?.includes('admin') || resource?.createdById === actor.id);
}

module.exports = {
  normalizeEmail,
  randomToken,
  hashToken,
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  validateAuthConfiguration,
  encryptSecret,
  decryptSecret,
  generateTotpSecret,
  totpCode,
  matchingTotpStep,
  verifyTotp,
  totpUri,
  hasPermission,
  canManageOwnedResource
};
