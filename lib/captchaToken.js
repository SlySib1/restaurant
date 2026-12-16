const crypto = require('crypto');
const { jwtSecret } = require('./jwt');
const { randomCaptchaCode, sha256, safeEqual, CAPTCHA_TTL_MS } = require('./security');

// CAPTCHA không phiên cho API: mã được ký HMAC-SHA256 cùng hạn dùng.
// Client chỉ nhận ảnh SVG và token đã ký; mã gốc không rời server.

function sign(payload) {
  return crypto.createHmac('sha256', jwtSecret()).update(payload).digest('base64url');
}

function issueCaptchaToken() {
  const code = randomCaptchaCode(5);
  const payload = Buffer.from(JSON.stringify({ h: sha256(code), exp: Date.now() + CAPTCHA_TTL_MS })).toString('base64url');
  return { token: `${payload}.${sign(payload)}`, code };
}

function verifyCaptchaToken(token, answer) {
  if (typeof token !== 'string' || typeof answer !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, signature] = parts;
  if (!safeEqual(sign(payload), signature)) return false;

  let data;
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch (error) {
    return false;
  }
  if (!data || typeof data.h !== 'string' || Number(data.exp) < Date.now()) return false;

  const normalized = answer.replace(/\s+/g, '').toUpperCase();
  if (!normalized) return false;
  return safeEqual(sha256(normalized), data.h);
}

module.exports = { issueCaptchaToken, verifyCaptchaToken };
