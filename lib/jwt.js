const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ISSUER = 'bepnha-api';
const AUDIENCE = 'bepnha-web';
const DEFAULT_ACCESS_TTL_SECONDS = 15 * 60;

let cachedSecret = null;

function jwtSecret() {
  if (cachedSecret) return cachedSecret;
  const secret = String(process.env.JWT_SECRET || process.env.SESSION_SECRET || '').trim();
  if (secret.length >= 32) {
    cachedSecret = secret;
    return cachedSecret;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Thiếu JWT_SECRET (hoặc SESSION_SECRET) tối thiểu 32 ký tự cho API.');
  }
  cachedSecret = crypto.randomBytes(32).toString('hex');
  console.warn('[cảnh báo] Chưa có JWT_SECRET — dùng khóa tạm cho môi trường phát triển.');
  return cachedSecret;
}

function accessTtlSeconds() {
  const parsed = Number.parseInt(process.env.JWT_ACCESS_TTL_SECONDS, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_ACCESS_TTL_SECONDS;
  return Math.min(Math.max(parsed, 30), 60 * 60);
}

function refreshTtlMs(rememberMe = false) {
  const days = Number.parseInt(process.env.REFRESH_TOKEN_TTL_DAYS, 10);
  const baseDays = Number.isFinite(days) && days > 0 ? Math.min(days, 30) : 7;
  return (rememberMe ? 30 : baseDays) * 24 * 60 * 60 * 1000;
}

// Access token HS256: payload chỉ chứa định danh và phiên bản token.
// Role luôn đọc lại từ database ở mỗi request, không tin payload.
function signAccessToken(user) {
  return jwt.sign(
    { sub: user.id, tv: Number(user.tokenVersion) || 0, jti: crypto.randomUUID() },
    jwtSecret(),
    {
      algorithm: 'HS256',
      expiresIn: accessTtlSeconds(),
      issuer: ISSUER,
      audience: AUDIENCE
    }
  );
}

function verifyAccessToken(token) {
  return jwt.verify(token, jwtSecret(), {
    algorithms: ['HS256'],
    issuer: ISSUER,
    audience: AUDIENCE
  });
}

module.exports = {
  jwtSecret,
  accessTtlSeconds,
  refreshTtlMs,
  signAccessToken,
  verifyAccessToken
};
